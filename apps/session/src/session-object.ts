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
  restore,
  step,
  type Input,
  type Output,
  type Runtime,
} from "./core/session";
import { heldPoint, searchWanted } from "./core/meeting";
import type { SessionState } from "./core/types";

import { fairPointConfig, findMeeting } from "./fair-point";

const RECORD = "session";

/** What each socket carries through hibernation. */
interface Attachment {
  readonly conn: string;
  readonly memberId: string | null;
}

function attachmentOf(ws: WebSocket): Attachment | null {
  const value: unknown = ws.deserializeAttachment();
  if (typeof value !== "object" || value === null) return null;
  const { conn, memberId } = value as Record<string, unknown>;
  if (typeof conn !== "string") return null;
  return { conn, memberId: typeof memberId === "string" ? memberId : null };
}

export class SessionObject extends DurableObject {
  private runtime: Runtime = restore(null, []);
  /** Whether a search is running. One at a time; lost with the memory, and the next input starts another. */
  private searching = false;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // Answered by the platform without waking this object. A phone sends it
    // to find out whether its socket is still alive.
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
    void ctx.blockConcurrencyWhile(async () => {
      const state = (await ctx.storage.get<SessionState>(RECORD)) ?? null;
      const live = ctx
        .getWebSockets()
        .map(attachmentOf)
        .filter((attachment) => attachment !== null);
      this.runtime = restore(state, live);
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

  /** Whether this link opens a session: it exists, has not expired, and the key is its key. */
  exists(key: string): boolean {
    const { state } = this.runtime;
    return state !== null && Date.now() < state.expiresAt && state.key === key;
  }

  /** The WebSocket upgrade for one browser context. The link's key is `?k=`. */
  override async fetch(request: Request): Promise<Response> {
    if (!this.exists(new URL(request.url).searchParams.get("k") ?? "")) {
      return new Response("No such session", { status: 404 });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", {
        status: 426,
        headers: { Upgrade: "websocket" },
      });
    }
    const pair = new WebSocketPair();
    const conn = crypto.randomUUID();
    this.ctx.acceptWebSocket(pair[1], [conn]);
    const attachment: Attachment = { conn, memberId: null };
    pair[1].serializeAttachment(attachment);
    await this.apply({ kind: "open", conn });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(
    ws: WebSocket,
    data: string | ArrayBuffer,
  ): Promise<void> {
    const conn = attachmentOf(ws)?.conn;
    if (conn === undefined) return;
    await this.apply({
      kind: "message",
      conn,
      data: typeof data === "string" ? data : null,
    });
    // Not awaited: the next message must not wait for a search.
    this.ctx.waitUntil(this.findPoint());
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
        const meeting = await findMeeting(
          origins,
          heldPoint(state.meeting, origins),
          Date.now(),
          fairPointConfig(this.env),
          (input, init) => fetch(input, init),
        );
        await this.apply({ kind: "answer", origins, meeting });
      }
    } finally {
      this.searching = false;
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

  /** Armed for the session's expiry time when the session is created. */
  override async alarm(): Promise<void> {
    const { state } = this.runtime;
    if (state === null) return;
    if (Date.now() < state.expiresAt) {
      await this.ctx.storage.setAlarm(state.expiresAt);
      return;
    }
    await this.apply({ kind: "expire" });
  }

  private async closed(ws: WebSocket): Promise<void> {
    const conn = attachmentOf(ws)?.conn;
    if (conn !== undefined) await this.apply({ kind: "close", conn });
  }

  /**
   * Run one input through the reducer and carry out what it returns, in this
   * order: write or delete the record, then send, then close.
   */
  private async apply(input: Input): Promise<Output> {
    const out = step(this.runtime, input, { now: Date.now() });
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
        if (attachmentOf(ws)?.memberId !== memberId) {
          const attachment: Attachment = { conn, memberId };
          ws.serializeAttachment(attachment);
        }
      }
    }
    for (const { conn, code, reason } of out.close) {
      failed.delete(conn);
      for (const ws of this.ctx.getWebSockets(conn)) {
        try {
          ws.close(code, reason);
        } catch {
          // Already closed.
        }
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
