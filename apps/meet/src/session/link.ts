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
}

export interface LinkPorts {
  connect(events: SocketEvents): SocketPort;
  /** Whether the link opens a session. Null when that can't be told now. */
  exists(): Promise<boolean | null>;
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
  readonly roster: readonly { readonly id: string; readonly name: string }[];
  readonly full: boolean;
  /** Why the last `join` or `rejoin` was refused. */
  readonly refusal: ErrorCode | null;
  readonly memberId: string | null;
  readonly snapshot: Snapshot | null;
}

const RETRY_MS = [500, 1000, 2000, 4000, 8000] as const;
const PING_EVERY_MS = 20_000;
const SILENCE_MS = 10_000;

const START: LinkState = {
  phase: "connecting",
  online: false,
  roster: [],
  full: false,
  refusal: null,
  memberId: null,
  snapshot: null,
};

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
  private lastPosition: Position | null = null;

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

  /** The page is visible again, or the network is back: find out now, not later. */
  wake(): void {
    if (this.stopped) return;
    if (this.socket === null) {
      this.failures = 0;
      this.connect();
    } else if (this.silenceTimer === null) {
      this.ping();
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
    this.lastPosition = position;
    if (this.send({ t: "position", ...position })) this.lastPosition = null;
  }

  /** Send a message as a member. False when it could not go: nothing is queued. */
  send(message: ClientMessage): boolean {
    if (this.state.phase !== "in" || !this.state.online) return false;
    this.write(message);
    return true;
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
    this.heard();
    if (text === "pong") return;
    const message = JSON.parse(text) as ServerMessage;
    switch (message.t) {
      case "hello":
        this.hello(message);
        return;
      case "welcome":
        this.failures = 0;
        this.remember({ token: this.saved?.token ?? "", pending: null });
        this.update({
          phase: "in",
          online: true,
          refusal: null,
          memberId: message.memberId,
          snapshot: message.snapshot,
        });
        if (this.lastPosition !== null) this.position(this.lastPosition);
        return;
      case "snapshot": {
        const { t: _t, ...snapshot } = message;
        this.update({ snapshot });
        return;
      }
      case "left":
        this.finish("left");
        return;
      case "expired":
        this.finish("ended");
        return;
      case "error":
        this.refused(message.code);
        return;
    }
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
        this.finish("not-found");
        return;
      // This browser's member left, or was never let in: ask for a name.
      case "unknown-token":
      case "unknown-member":
      case "name-taken":
      case "session-full":
        this.remember(null);
        this.update({
          phase: "choosing",
          online: true,
          refusal: code === "unknown-token" ? null : code,
          memberId: null,
          snapshot: null,
        });
        return;
      // The others change nothing here: the next snapshot shows how things
      // stand, and a refused connection is closed by the session.
      default:
        return;
    }
  }

  private lost(): void {
    const { greeted } = this;
    this.socket = null;
    this.clearTimers();
    this.update({ online: false });
    const wait =
      RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)] ?? RETRY_MS[0];
    this.failures += 1;
    this.retryTimer = this.ports.setTimer(
      () => this.connect(),
      wait * (0.75 + this.ports.random() / 2),
    );
    if (greeted) return;
    // Compatibility: a browser hides the status of a refused WebSocket, so
    // whether the session exists is asked separately.
    const { generation } = this;
    void this.ports.exists().then((exists) => {
      if (exists !== false || this.stopped) return;
      if (generation === this.generation) this.finish("not-found");
    });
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

  private write(message: ClientMessage): void {
    this.socket?.send(JSON.stringify(message));
  }

  private ping(): void {
    if (this.socket === null || this.silenceTimer !== null) return;
    this.expectSomething();
    this.socket.send("ping");
  }

  /** Give the socket up unless something arrives on it soon. */
  private expectSomething(): void {
    this.silenceTimer = this.ports.setTimer(() => {
      // Nothing came. The browser itself may take minutes to notice.
      this.generation += 1;
      this.socket?.close();
      this.lost();
    }, SILENCE_MS);
  }

  private heard(): void {
    if (this.silenceTimer !== null) this.ports.clearTimer(this.silenceTimer);
    this.silenceTimer = null;
    if (this.greeted) this.pingLater();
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
