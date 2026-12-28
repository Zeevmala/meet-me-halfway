/**
 * One phone's connection to its session: it gets in, stays in, and shows what
 * the session last said. Design: docs/designs/2026-12-26-two-person-midpoint.md
 *
 * The promise it keeps with the session object: nothing but the person's own
 * `leave` takes them out. The token is made and stored before it is first
 * sent, and an unanswered `join` is sent again as it was, so a lost reply, a
 * dead socket or a closed page cannot turn one person into two.
 *
 * Sockets, timers, the clock, chance and storage come in as arguments, so
 * every order of events can be replayed in a test.
 */
import type {
  ClientMessage,
  ErrorCode,
  RosterEntry,
  ServerMessage,
  Snapshot,
  TravelMode,
} from "./protocol";

export interface SocketEvents {
  onMessage(text: string): void;
  onClose(): void;
}

export interface SocketPort {
  send(text: string): void;
  close(): void;
}

type Entry = Extract<ClientMessage, { t: "join" | "rejoin" }>;

/** What this browser keeps for one session. */
export interface Saved {
  readonly token: string;
  /** The `join` or `rejoin` that has not been answered yet. Null once a member. */
  readonly pending: Entry | null;
  /** How often this person had been taken up from a new browser when this one last did, or first came in. */
  readonly rejoins?: number;
}

export interface LinkPorts {
  connect(events: SocketEvents): SocketPort;
  now(): number;
  setTimer(run: () => void, ms: number): number;
  clearTimer(id: number): void;
  /** Uniform in [0, 1). */
  random(): number;
  newToken(): string;
  load(): Saved | null;
  save(saved: Saved | null): void;
}

export type Phase =
  /** Nothing is known about the session yet. */
  | "connecting"
  /** The session is there and this browser is nobody in it. */
  | "choosing"
  /** A `join` or `rejoin` is on its way. */
  | "joining"
  | "in"
  | "left"
  | "ended"
  | "not-found";

export interface Position {
  readonly lat: number;
  readonly lng: number;
  readonly accuracyM: number;
}

export interface LinkState {
  readonly phase: Phase;
  /** Whether what is shown is live. */
  readonly online: boolean;
  readonly roster: readonly RosterEntry[];
  readonly full: boolean;
  /** Why the last `join` or `rejoin` was refused. */
  readonly refusal: ErrorCode | null;
  readonly memberId: string | null;
  readonly snapshot: Snapshot | null;
  /** When the snapshot came, on this phone's clock. */
  readonly snapshotAt: number;
  /** See `Saved.rejoins`. More than this in a snapshot means another browser speaks for this person too. */
  readonly knownRejoins: number;
}

const RETRY_MS = [500, 1000, 2000, 4000, 8000] as const;
const PING_EVERY_MS = 20_000;
const SILENCE_MS = 10_000;
/** After the page was away: a live socket answers well within this, and someone is looking at the screen. */
const WAKE_SILENCE_MS = 3000;
/**
 * How old something may be and still be said again. A page that is asleep runs
 * no timers, so it can wake hours later with a tap that was never answered.
 */
const TAP_KEEPS_MS = 10_000;
const POSITION_KEEPS_MS = 30_000;

const START: LinkState = {
  phase: "connecting",
  online: false,
  roster: [],
  full: false,
  refusal: null,
  memberId: null,
  snapshot: null,
  snapshotAt: 0,
  knownRejoins: 0,
};

/** What the session said, or null when it can't be read. */
function read(text: string): ServerMessage | null {
  try {
    const value: unknown = JSON.parse(text);
    const isMessage = typeof value === "object" && value !== null;
    return isMessage && "t" in value ? (value as ServerMessage) : null;
  } catch {
    return null;
  }
}

export class Link {
  state: LinkState = START;
  private readonly listeners = new Set<() => void>();
  private saved: Saved | null;
  private socket: SocketPort | null = null;
  /** Counts sockets, so that a late event from one given up is ignored. */
  private generation = 0;
  private greeted = false;
  private failures = 0;
  private stopped = true;
  private retryTimer: number | null = null;
  private pingTimer: number | null = null;
  private silenceTimer: number | null = null;
  /**
   * What was sent, or could not go yet, and has had no sign since that the
   * session got it. Positions only the newest; taps only for as long as it
   * takes to replace a socket that was dead when the page came back.
   */
  private unproven: { readonly message: ClientMessage; readonly at: number }[] =
    [];
  /** The page was away, and only the answer to a ping sent since then shows that the socket lives. */
  private doubted = false;

  constructor(private readonly ports: LinkPorts) {
    this.saved = ports.load();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getState = (): LinkState => this.state;

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  /** Let go of the socket and every timer. The person stays in the session. */
  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.clearTimers();
    this.socket?.close();
    this.socket = null;
  }

  /**
   * The page is visible again, or the network changed. The socket may be dead
   * without the browser knowing, so find out now and be back in seconds.
   */
  wake(): void {
    if (this.stopped) return;
    this.failures = 0;
    if (this.socket === null) {
      this.connect();
      return;
    }
    this.expectSomething(WAKE_SILENCE_MS, () => this.connect());
    if (this.greeted) {
      this.doubted = true;
      this.socket.send("ping");
    }
  }

  join(name: string, mode: TravelMode): void {
    this.enter((token) => ({ t: "join", token, name, mode }));
  }

  rejoin(memberId: string): void {
    this.enter((token) => ({ t: "rejoin", token, memberId }));
  }

  /** Where this person is now. The newest one is sent as soon as they are in and online. */
  position(position: Position): void {
    const message: ClientMessage = { t: "position", ...position };
    this.unproven = this.unproven.filter(
      ({ message: { t } }) => t !== "position",
    );
    if (!this.send(message)) this.keep(message);
  }

  /** Send a message as a member. False when it could not go. */
  send(message: ClientMessage): boolean {
    if (this.state.phase !== "in" || !this.state.online) return false;
    this.keep(message);
    this.write(message);
    return true;
  }

  private keep(message: ClientMessage): void {
    this.unproven.push({ message, at: this.ports.now() });
  }

  /** Say again what a dead socket may have swallowed, unless its time has passed. */
  private repeat(): void {
    const now = this.ports.now();
    this.unproven = this.unproven.filter(
      ({ message, at }) =>
        now - at <=
        (message.t === "position" ? POSITION_KEEPS_MS : TAP_KEEPS_MS),
    );
    for (const { message } of this.unproven) this.write(message);
  }

  private enter(build: (token: string) => Entry): void {
    if (this.state.phase !== "choosing") return;
    const pending = build(this.saved?.token ?? this.ports.newToken());
    this.remember({ token: pending.token, pending });
    this.update({ phase: "joining", refusal: null });
    if (this.greeted) this.write(pending);
  }

  private connect(): void {
    this.clearTimers();
    const generation = ++this.generation;
    this.greeted = false;
    this.doubted = false;
    const current = (run: () => void) => () => {
      if (generation === this.generation && !this.stopped) run();
    };
    this.socket = this.ports.connect({
      onMessage: (text) => current(() => this.received(text))(),
      onClose: current(() => this.lost()),
    });
    this.expectSomething();
  }

  private received(text: string): void {
    // What came before the page went to sleep is read when it wakes. It says
    // nothing about the socket now.
    if (text === "pong") this.doubted = false;
    if (!this.doubted) this.heard();
    if (text === "pong") return;
    const message = read(text);
    if (message === null) {
      // It may have been the answer this waits for. A new connection gets another.
      this.generation += 1;
      this.socket?.close();
      this.lost();
      return;
    }
    switch (message.t) {
      case "hello":
        this.hello(message);
        return;
      case "welcome":
        this.failures = 0;
        this.welcomed(message);
        // Said to a socket that turned out to be dead, or while there was none.
        // Arriving twice does no harm: a proposal is answered by its id.
        this.repeat();
        return;
      case "snapshot": {
        const { t: _t, ...snapshot } = message;
        this.update({ snapshot, snapshotAt: this.ports.now() });
        return;
      }
      case "left":
        this.finish("left");
        return;
      case "expired":
      case "ended":
        this.finish("ended");
        return;
      case "error":
        this.refused(message.code);
        return;
    }
  }

  private welcomed({
    memberId,
    snapshot,
  }: Extract<ServerMessage, { t: "welcome" }>): void {
    const { saved } = this;
    const count =
      snapshot.members.find(({ id }) => id === memberId)?.rejoinCount ?? 0;
    // This browser's own way in is part of the count. Anyone else's comes on top.
    const cameInNow = saved === null || saved.pending !== null;
    const knownRejoins = cameInNow ? count : (saved.rejoins ?? count);
    this.remember({
      token: saved?.token ?? "",
      pending: null,
      rejoins: knownRejoins,
    });
    this.update({
      phase: "in",
      online: true,
      refusal: null,
      memberId,
      snapshot,
      snapshotAt: this.ports.now(),
      knownRejoins,
    });
  }

  private hello({
    roster,
    full,
  }: Extract<ServerMessage, { t: "hello" }>): void {
    this.greeted = true;
    this.pingLater();
    this.update({ roster, full });
    if (this.saved === null) {
      this.failures = 0;
      this.update({ phase: "choosing", online: true });
      return;
    }
    if (this.state.phase === "connecting") this.update({ phase: "joining" });
    const seq = this.state.snapshot?.seq;
    this.write(
      this.saved.pending ?? {
        t: "resume",
        token: this.saved.token,
        ...(seq === undefined ? {} : { lastSeq: seq }),
      },
    );
  }

  private refused(code: ErrorCode): void {
    switch (code) {
      case "session-not-found":
        this.gone();
        return;
      // This browser's member left, or was never let in: ask for a name.
      case "unknown-token":
      case "unknown-member":
      case "name-taken":
      case "session-full":
        this.startOver(code === "unknown-token" ? null : code);
        return;
      // The session can't read who this browser says it is. What is kept would
      // be sent again on every visit, so it goes, and the person can start over.
      case "bad-message":
      case "too-large":
        if (this.saved === null) return;
        if (this.state.phase === "in" && this.state.online) return;
        this.startOver(code);
        return;
      // The others change nothing here: the next snapshot shows how things
      // stand, and a refused connection is closed by the session.
      default:
        return;
    }
  }

  /** This browser is nobody here: ask for a name. */
  private startOver(refusal: ErrorCode | null): void {
    this.remember(null);
    this.update({
      phase: "choosing",
      online: true,
      refusal,
      memberId: null,
      snapshot: null,
    });
    this.forgetTaps();
  }

  private lost(): void {
    this.socket = null;
    // The screen says "Reconnecting…" now, and the person can tap again.
    this.forgetTaps();
    this.clearTimers();
    this.update({ online: false });
    const wait =
      RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)] ?? RETRY_MS[0];
    this.failures += 1;
    this.retryTimer = this.ports.setTimer(
      () => this.connect(),
      wait * (0.75 + this.ports.random() / 2),
    );
  }

  /** There is no session here. Someone who was in it slept through its end; to anyone else the link is wrong. */
  private gone(): void {
    const wasIn = this.saved !== null && this.saved.pending === null;
    this.finish(wasIn ? "ended" : "not-found");
  }

  private finish(phase: "left" | "ended" | "not-found"): void {
    this.stop();
    this.remember(null);
    this.update({
      phase,
      online: false,
      memberId: null,
      snapshot: null,
    });
  }

  private forgetTaps(): void {
    this.unproven = this.unproven.filter(
      ({ message: { t } }) => t === "position",
    );
  }

  private write(message: ClientMessage): void {
    this.socket?.send(JSON.stringify(message));
  }

  private ping(): void {
    if (this.socket === null || this.silenceTimer !== null) return;
    this.expectSomething();
    this.socket.send("ping");
  }

  /** Give the socket up unless something arrives on it soon. The browser itself may take minutes to notice. */
  private expectSomething(
    within = SILENCE_MS,
    then = (): void => this.lost(),
  ): void {
    if (this.silenceTimer !== null) this.ports.clearTimer(this.silenceTimer);
    this.silenceTimer = this.ports.setTimer(() => {
      this.generation += 1;
      this.socket?.close();
      this.socket = null;
      this.update({ online: false });
      then();
    }, within);
  }

  private heard(): void {
    if (this.silenceTimer !== null) this.ports.clearTimer(this.silenceTimer);
    this.silenceTimer = null;
    // The session answers every message, so something after it is the proof.
    if (this.state.phase === "in" && this.state.online) this.unproven = [];
    // By the clock and not after a silence: the session goes by the last ping
    // to tell a live connection from one that was left behind.
    if (this.greeted && this.pingTimer === null) this.pingLater();
  }

  private pingLater(): void {
    if (this.pingTimer !== null) this.ports.clearTimer(this.pingTimer);
    this.pingTimer = this.ports.setTimer(() => {
      this.pingTimer = null;
      this.ping();
    }, PING_EVERY_MS);
  }

  private clearTimers(): void {
    for (const timer of [this.retryTimer, this.pingTimer, this.silenceTimer]) {
      if (timer !== null) this.ports.clearTimer(timer);
    }
    this.retryTimer = null;
    this.pingTimer = null;
    this.silenceTimer = null;
  }

  private remember(saved: Saved | null): void {
    this.saved = saved;
    this.ports.save(saved);
  }

  private update(change: Partial<LinkState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }
}
