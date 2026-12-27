/**
 * The real session reducer as this test's server, behind sockets that can be
 * cut at any moment, on a clock stepped by hand.
 */
import { step, type Runtime } from "../../session/src/core/session";
import type { Meeting } from "../../session/src/core/types";
import { searchWanted } from "../../session/src/core/meeting";
import type { Saved, SocketEvents, LinkPorts } from "../src/session/link";

interface Timer {
  at: number;
  run: () => void;
}

export class ManualClock {
  now = Date.UTC(2026, 11, 26, 20, 0, 0);
  private timers = new Map<number, Timer>();
  private next = 1;

  readonly setTimer = (run: () => void, ms: number): number => {
    const id = this.next++;
    this.timers.set(id, { at: this.now + ms, run });
    return id;
  };
  readonly clearTimer = (id: number): void => {
    this.timers.delete(id);
  };

  /** Move time on, running what falls due in order. */
  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const due = [...this.timers]
        .filter(([, timer]) => timer.at <= end)
        .sort(([, a], [, b]) => a.at - b.at)[0];
      if (due === undefined) break;
      const [id, timer] = due;
      this.timers.delete(id);
      this.now = Math.max(this.now, timer.at);
      timer.run();
    }
    this.now = end;
  }

  get pending(): number {
    return this.timers.size;
  }
}

interface ServerSocket {
  readonly events: SocketEvents;
  /** The phone's end is gone, whether or not the server knows. */
  dead: boolean;
}

export class FakeServer {
  runtime: Runtime = { state: null, bindings: new Map() };
  readonly sockets = new Map<string, ServerSocket>();
  /** No connection opens while this is set. */
  unreachable = false;
  /** Connections neither open nor fail while this is set. */
  silent = false;
  /** How many of the next replies are lost on the way back. */
  loseReplies = 0;
  readonly received: string[] = [];
  connects = 0;

  constructor(readonly clock: ManualClock) {
    this.apply({ kind: "create", code: "ABCDEF", key: "K".repeat(22) });
  }

  apply(input: Parameters<typeof step>[1]): void {
    const out = step(this.runtime, input, { now: this.clock.now });
    this.runtime = out.runtime;
    for (const { conn, message } of out.send) {
      const socket = this.sockets.get(conn);
      if (socket === undefined || socket.dead) continue;
      if (message.t !== "hello" && this.loseReplies > 0) {
        this.loseReplies -= 1;
        continue;
      }
      socket.events.onMessage(JSON.stringify(message));
    }
    for (const { conn } of out.close) this.cut(conn, false);
  }

  /** The service finds this point for whoever is placed. */
  answer(meeting: Meeting | null): void {
    const { state } = this.runtime;
    const origins = state && searchWanted(state, this.clock.now);
    if (origins) this.apply({ kind: "answer", origins, meeting });
  }

  /** The socket closes. With `tell`, the server learns of it too. */
  cut(conn: string, tell = true): void {
    const socket = this.sockets.get(conn);
    if (socket === undefined) return;
    this.sockets.delete(conn);
    if (tell) this.apply({ kind: "close", conn });
    if (!socket.dead) socket.events.onClose();
  }

  cutAll(): void {
    for (const conn of [...this.sockets.keys()]) this.cut(conn);
  }

  get names(): string[] {
    return this.runtime.state?.members.map(({ name }) => name) ?? [];
  }

  /** One phone's ports onto this server. `saved` is its browser storage. */
  phone(saved: { value: Saved | null } = { value: null }): LinkPorts {
    let tokens = 0;
    const phone = ++this.phones;
    return {
      connect: (events) => {
        const conn = `c${++this.connects}`;
        if (this.unreachable || this.runtime.state === null) {
          this.clock.setTimer(() => events.onClose(), 0);
          return { send: () => undefined, close: () => undefined };
        }
        if (this.silent) {
          return { send: () => undefined, close: () => undefined };
        }
        const socket: ServerSocket = { events, dead: false };
        this.clock.setTimer(() => {
          this.sockets.set(conn, socket);
          this.apply({ kind: "open", conn });
        }, 0);
        return {
          send: (text) => {
            if (socket.dead || !this.sockets.has(conn)) return;
            this.received.push(text);
            if (text === "ping") events.onMessage("pong");
            else this.apply({ kind: "message", conn, data: text });
          },
          close: () => {
            if (!this.sockets.has(conn)) return;
            this.sockets.delete(conn);
            this.apply({ kind: "close", conn });
          },
        };
      },
      exists: () =>
        Promise.resolve(this.unreachable ? null : this.runtime.state !== null),
      now: () => this.clock.now,
      setTimer: this.clock.setTimer,
      clearTimer: this.clock.clearTimer,
      random: () => 0.5,
      newToken: () => `p${phone}t${++tokens}`.padEnd(43, "A"),
      load: () => saved.value,
      save: (value) => {
        saved.value = value;
      },
    };
  }
  private phones = 0;
}
