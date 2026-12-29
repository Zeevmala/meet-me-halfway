/**
 * The session's Durable Object: one per session, addressed by the session
 * code. It runs the reducer in `core/session.ts`, stores the record the
 * reducer marks durable and holds the WebSockets.
 * It is also the only caller of the fair point service.
 * Design: docs/designs/2026-12-23-rebuild-session-object.md, extended by
 * docs/designs/2026-12-26-two-person-midpoint.md
 *
 * Compatibility: this uses the WebSocket Hibernation API, so the platform can
 * drop the object from memory while its sockets stay open. Nothing is kept in
 * memory that the constructor cannot rebuild from storage and the sockets'
 * attachments.
 */
import { DurableObject } from "cloudflare:workers";
import {
  outsideArea,
  restore,
  step,
  type Input,
  type Output,
  type Runtime,
} from "./core/session";
import keepOutAreas from "../../fair-point/fair_point/keep_out.geojson";
import meetingArea from "../../fair-point/fair_point/meeting_area.geojson";
import noRoutesAreas from "../../fair-point/fair_point/no_routes.geojson";
import peopleArea from "../../fair-point/fair_point/people_area.geojson";
import { Allowance } from "./core/allowance";
import { readCovered } from "./core/keep-out";
import { heldPoint, searchDueAt, searchWanted } from "./core/meeting";
import { placesDueAt, placesWanted } from "./core/places";
import { parseOpening } from "./core/protocol";
import {
  CLOSE,
  type ErrorCode,
  LIMITS,
  type ServerMessage,
  type SessionState,
} from "./core/types";
import { fairPointConfig, findMeeting, findPlaces } from "./fair-point";

const RECORD = "session";

/** What each socket carries through hibernation. */
interface Attachment {
  readonly conn: string;
  readonly memberId: string | null;
  /** It has not shown the link's key yet, and the reducer doesn't know of it. */
  readonly stranger: boolean;
  /** When it opened, in milliseconds since the epoch. */
  readonly openedAt: number;
  /** This object closed it. The platform may list it until the phone's side answers. */
  readonly closed: boolean;
}

function attachmentOf(ws: WebSocket): Attachment | null {
  const value: unknown = ws.deserializeAttachment();
  if (typeof value !== "object" || value === null) return null;
  const { conn, memberId, stranger, openedAt, closed } = value as Record<
    string,
    unknown
  >;
  if (typeof conn !== "string") return null;
  return {
    conn,
    memberId: typeof memberId === "string" ? memberId : null,
    stranger: stranger !== false,
    openedAt: typeof openedAt === "number" ? openedAt : 0,
    closed: closed === true,
  };
}

/** Read once, when the Worker starts. With a bad file it does not start. */
const KEEP_OUT = readCovered(JSON.parse(meetingArea), JSON.parse(keepOutAreas));
const NO_PEOPLE = readCovered(
  JSON.parse(peopleArea),
  JSON.parse(noRoutesAreas),
);

/** An open page pings every 20 seconds. After three missed, nobody is looking at it. */
const WATCHED_MS = 60 * 1000;

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** What one connection may still send. Lost with the memory, which a busy connection keeps alive. */
interface Traffic {
  readonly allowance: Allowance;
  /** Messages dropped, less those let through since. */
  dropped: number;
  /** Whether it has been told since the last one that got through. */
  told: boolean;
}

export class SessionObject extends DurableObject {
  private runtime: Runtime = restore(null, [], KEEP_OUT);
  /** Whether a search is running. One at a time; lost with the memory, and the next input starts another. */
  private searching = false;
  /** Whether places are being asked for. One question at a time, and never in the way of a search. */
  private askingPlaces = false;
  private readonly searches = new Allowance(LIMITS.searches, Date.now());
  private readonly placeSearches = new Allowance(LIMITS.searches, Date.now());
  private readonly traffic = new Map<string, Traffic>();
  /** One for each connection that has not shown the key. Cleared as soon as it has: a timer keeps the object from hibernating. */
  private readonly patience = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // Answered by the platform without waking this object. A phone sends it
    // to find out whether its socket is still alive.
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
    void ctx.blockConcurrencyWhile(async () => {
      const state = (await ctx.storage.get<SessionState>(RECORD)) ?? null;
      const live = this.open()
        .map(({ attachment }) => attachment)
        .filter(({ stranger }) => !stranger);
      this.runtime = restore(state, live, KEEP_OUT);
    });
  }

  /** Create the session under this code. False if one already exists here. */
  async create(code: string, key: string): Promise<boolean> {
    const out = await this.apply({ kind: "create", code, key });
    const expiresAt = out.runtime.state?.expiresAt;
    if (out.created !== true || expiresAt === undefined) return false;
    await this.ctx.storage.setAlarm(expiresAt);
    return true;
  }

  /** Whether this key opens a session here: there is one, it has not expired, and the key is its key. */
  private opens(key: string): boolean {
    const { state } = this.runtime;
    return state !== null && Date.now() < state.expiresAt && state.key === key;
  }

  /** The sockets this object has not closed, with what each carries. */
  private open(): { ws: WebSocket; attachment: Attachment }[] {
    return this.ctx.getWebSockets().flatMap((ws) => {
      const attachment = attachmentOf(ws);
      return attachment === null || attachment.closed
        ? []
        : [{ ws, attachment }];
    });
  }

  /**
   * The WebSocket upgrade for one browser context; the Worker has checked that
   * it is one. Anyone gets it, also where there is no session, and hears
   * nothing on it until they show the link's key. A phone that fell asleep
   * just before it did is closed without a word: it is told nothing untrue,
   * and tries again.
   */
  override fetch(): Response {
    const strangers = this.open()
      .filter(({ attachment }) => attachment.stranger)
      .sort((a, b) => a.attachment.openedAt - b.attachment.openedAt);
    const over = strangers.length + 1 - LIMITS.strangers;
    for (const { ws } of strangers.slice(0, Math.max(0, over))) {
      this.close(ws, CLOSE.noKey, "no key yet");
    }
    const pair = new WebSocketPair();
    const [phone, ws] = [pair[0], pair[1]];
    const conn = crypto.randomUUID();
    this.ctx.acceptWebSocket(ws, [conn]);
    ws.serializeAttachment({
      conn,
      memberId: null,
      stranger: true,
      openedAt: Date.now(),
      closed: false,
    } satisfies Attachment);
    this.patience.set(
      conn,
      setTimeout(
        () => this.close(ws, CLOSE.noKey, "no key yet"),
        LIMITS.strangerMs,
      ),
    );
    return new Response(null, { status: 101, webSocket: phone });
  }

  private stopWaitingFor(conn: string): void {
    clearTimeout(this.patience.get(conn));
    this.patience.delete(conn);
  }

  private refuse(ws: WebSocket, code: ErrorCode): void {
    const message: ServerMessage = { t: "error", code };
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // Gone already.
    }
  }

  /** The same words and the same close for a wrong key, something else said first, and no session. */
  private turnAway(ws: WebSocket): void {
    this.refuse(ws, "session-not-found");
    this.close(ws, CLOSE.notFound, "no session");
  }

  /** Close a socket and mark it: the platform may go on listing it. */
  private close(ws: WebSocket, code: number, reason: string): void {
    const attachment = attachmentOf(ws);
    try {
      if (attachment !== null) {
        this.stopWaitingFor(attachment.conn);
        ws.serializeAttachment({
          ...attachment,
          closed: true,
        } satisfies Attachment);
      }
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  /** The first message on a connection. With the right key it becomes one the session knows. */
  private async welcome(
    ws: WebSocket,
    attachment: Attachment,
    data: string | null,
  ): Promise<void> {
    const key = parseOpening(data);
    if (key === null || !this.opens(key)) {
      this.turnAway(ws);
      return;
    }
    this.stopWaitingFor(attachment.conn);
    const quietest = this.quietest();
    ws.serializeAttachment({
      ...attachment,
      stranger: false,
    } satisfies Attachment);
    await this.apply({ kind: "open", conn: attachment.conn, quietest });
  }

  /** Whether this connection may send a message now. When not, it is told so once. */
  private mayTalk(ws: WebSocket, conn: string): boolean {
    const now = Date.now();
    const traffic = this.traffic.get(conn) ?? {
      allowance: new Allowance(LIMITS.messages, now),
      dropped: 0,
      told: false,
    };
    this.traffic.set(conn, traffic);
    if (traffic.allowance.take(now)) {
      traffic.dropped = Math.max(0, traffic.dropped - 1);
      traffic.told = false;
      return true;
    }
    traffic.dropped += 1;
    if (!traffic.told) this.refuse(ws, "slow-down");
    traffic.told = true;
    if (traffic.dropped >= LIMITS.dropped) {
      this.close(ws, CLOSE.tooMuch, "too many messages");
    }
    return false;
  }

  /**
   * When this phone was last heard. One whose page is open pings every 20
   * seconds, and the platform keeps the time of the last one it answered.
   */
  private heardAt(ws: WebSocket, { openedAt }: Attachment): number {
    const pinged =
      this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
    return Math.max(openedAt, pinged);
  }

  /** The connection heard from longest ago. */
  private quietest(): string | null {
    let found: { conn: string; heardAt: number } | null = null;
    for (const { ws, attachment } of this.open()) {
      if (attachment.stranger) continue;
      const { conn } = attachment;
      const heardAt = this.heardAt(ws, attachment);
      if (found === null || heardAt < found.heardAt) found = { conn, heardAt };
    }
    return found?.conn ?? null;
  }

  override async webSocketMessage(
    ws: WebSocket,
    data: string | ArrayBuffer,
  ): Promise<void> {
    const attachment = attachmentOf(ws);
    if (attachment === null || attachment.closed) return;
    const text = typeof data === "string" ? data : null;
    if (attachment.stranger) {
      await this.welcome(ws, attachment, text);
      return;
    }
    const { conn } = attachment;
    if (!this.mayTalk(ws, conn)) return;
    await this.apply({ kind: "message", conn, data: text });
    // Not awaited: the next message must not wait for a search.
    this.ctx.waitUntil(this.lookAround());
  }

  /** The point first, then the places beside it, then when to try again what failed. */
  private async lookAround(): Promise<void> {
    await this.findPoint();
    await this.findPlaces();
    await this.setTimer();
  }

  /**
   * When a question that failed is to be asked again without a phone saying
   * anything, or null. Only while someone has the page open: the next message
   * asks again too, and nobody else waits for the answer.
   */
  private retryAt(state: SessionState): number | null {
    // Whoever is asking now sets the timer afterwards.
    if (this.searching || this.askingPlaces) return null;
    if (fairPointConfig(this.env) === null) return null;
    const since = Date.now() - WATCHED_MS;
    const isWatched = this.open().some(
      ({ ws, attachment }) =>
        !attachment.stranger && this.heardAt(ws, attachment) >= since,
    );
    if (!isWatched) return null;
    const due = [searchDueAt(state), placesDueAt(state)].filter(
      (at) => at !== null,
    );
    return due.length === 0 ? null : Math.min(...due);
  }

  /** Set the object's one alarm: to the session's end, or sooner to the next try. */
  private async setTimer(): Promise<void> {
    const armed = await this.ctx.storage.getAlarm();
    const { state } = this.runtime;
    if (state === null) return;
    const at = Math.min(state.expiresAt, this.retryAt(state) ?? Infinity);
    if (at !== armed) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Look for a fair point for as long as the record says one is wanted. An
   * answer can be out of date when it arrives; the reducer decides that.
   */
  private async findPoint(): Promise<void> {
    if (this.searching) return;
    this.searching = true;
    try {
      for (;;) {
        const { state } = this.runtime;
        const origins = state && searchWanted(state, Date.now());
        if (!origins) return;
        const wait = this.searches.wait(Date.now());
        if (wait > 0) {
          // Then look again at how things stand: they may have changed.
          await pause(wait);
          continue;
        }
        this.searches.take(Date.now());
        // Where someone outside the area is, is nobody else's to know.
        const meeting =
          outsideArea(origins, { now: Date.now(), noPeople: NO_PEOPLE }) ??
          (await findMeeting(
            origins,
            heldPoint(state.meeting, origins),
            Date.now(),
            fairPointConfig(this.env),
            (input, init) => fetch(input, init),
          ));
        await this.apply({ kind: "answer", origins, meeting });
      }
    } finally {
      this.searching = false;
    }
  }

  /** Ask for the places beside the point, once it is on the screens. */
  private async findPlaces(): Promise<void> {
    if (this.askingPlaces) return;
    this.askingPlaces = true;
    try {
      for (;;) {
        const { state } = this.runtime;
        const wanted = state && placesWanted(state, Date.now());
        if (!wanted) return;
        const wait = this.placeSearches.wait(Date.now());
        if (wait > 0) {
          await pause(wait);
          continue;
        }
        this.placeSearches.take(Date.now());
        const { point, origins } = wanted;
        const list = await findPlaces(
          origins,
          point,
          fairPointConfig(this.env),
          (input, init) => fetch(input, init),
        );
        await this.apply({ kind: "places", point, origins, list });
      }
    } finally {
      this.askingPlaces = false;
    }
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
  ): Promise<void> {
    await this.closed(ws);
    try {
      // Compatibility: completes the closing handshake where the runtime
      // does not do it itself. Codes a peer may not send (1005, 1006) throw.
      ws.close(code, reason);
    } catch {
      // The socket is already closed, which is the state this call wanted.
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.closed(ws);
  }

  /** The session has ended, or a question that failed is due again. */
  override async alarm(): Promise<void> {
    const { state } = this.runtime;
    if (state === null) return;
    if (Date.now() >= state.expiresAt) {
      await this.apply({ kind: "expire" });
      return;
    }
    // First the end, which must not depend on how the search goes.
    await this.ctx.storage.setAlarm(state.expiresAt);
    if (this.retryAt(state) !== null) await this.lookAround();
  }

  private async closed(ws: WebSocket): Promise<void> {
    const conn = attachmentOf(ws)?.conn;
    if (conn === undefined) return;
    this.traffic.delete(conn);
    this.stopWaitingFor(conn);
    await this.apply({ kind: "close", conn });
  }

  /**
   * Run one input through the reducer and carry out what it returns, in this
   * order: write or delete the record, then send, then close.
   */
  private async apply(input: Input): Promise<Output> {
    const out = step(this.runtime, input, {
      now: Date.now(),
      keepOut: KEEP_OUT,
      noPeople: NO_PEOPLE,
    });
    if (out.wipe) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    } else if (out.persist) {
      await this.ctx.storage.put(RECORD, out.runtime.state);
    }
    this.runtime = out.runtime;

    const failed = new Set<string>();
    for (const { conn, message } of out.send) {
      const text = JSON.stringify(message);
      for (const ws of this.ctx.getWebSockets(conn)) {
        try {
          ws.send(text);
        } catch {
          failed.add(conn);
        }
      }
    }
    for (const [conn, memberId] of out.runtime.bindings) {
      for (const ws of this.ctx.getWebSockets(conn)) {
        const attachment = attachmentOf(ws);
        if (attachment !== null && attachment.memberId !== memberId) {
          ws.serializeAttachment({
            ...attachment,
            memberId,
          } satisfies Attachment);
        }
      }
    }
    for (const { conn, code, reason } of out.close) {
      failed.delete(conn);
      for (const ws of this.ctx.getWebSockets(conn)) {
        this.close(ws, code, reason);
      }
    }
    // A socket that could not be written to is gone: tell the reducer, so the
    // member is shown as not connected. Each pass removes the connections it
    // handles, so this ends.
    for (const conn of failed) {
      await this.apply({ kind: "close", conn });
    }
    return out;
  }
}
