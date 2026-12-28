/**
 * Drives the reducer the way the Durable Object does, with a clock stepped by
 * hand, and checks on every step what must hold for every order of inputs:
 * one `seq`, one snapshot; `seq` never goes back; every bound connection is
 * sent the snapshot.
 */
import {
  restore,
  step,
  type Input,
  type Output,
  type Runtime,
} from "../../src/core/session";
import type { KeepOut } from "../../src/core/keep-out";
import type {
  ClientMessage,
  ServerMessage,
  SessionState,
  Snapshot,
} from "../../src/core/types";

/** The link's secret of every session in these tests. */
export const KEY = "K".repeat(22);

export const T0 = Date.UTC(2026, 11, 23, 12, 0, 0);

/** A well-formed member token for browser context `n`: 43 base64url characters. */
export function token(n: number): string {
  return `ctx${n}`.padEnd(43, "A");
}

function roundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class Sim {
  runtime: Runtime = restore(null, [], { polygons: [] });
  now = T0;
  /** What storage holds: written only when a step says so. */
  persisted: SessionState | null = null;
  highestSeq = 0;
  readonly inbox = new Map<string, ServerMessage[]>();
  readonly closed = new Map<string, { code: number; reason: string }>();
  private readonly snapshotBySeq = new Map<number, string>();
  private readonly lastSeqByConn = new Map<string, number>();

  constructor(
    code: string | null = "ABCDEF",
    /** A new version of the service can bring other areas. */
    public keepOut: KeepOut = { polygons: [] },
    public noRoutes: KeepOut = { polygons: [] },
  ) {
    if (code !== null) this.apply({ kind: "create", code, key: KEY });
  }

  apply(input: Input): Output {
    const out = step(this.runtime, input, {
      now: this.now,
      keepOut: this.keepOut,
      noRoutes: this.noRoutes,
    });
    this.runtime = out.runtime;
    if (out.wipe) this.persisted = null;
    else if (out.persist) this.persisted = roundTrip(out.runtime.state);

    const snapshotTo = new Set<string>();
    let stepSeq: number | null = null;
    for (const { conn, message } of out.send) {
      const box = this.inbox.get(conn) ?? [];
      box.push(message);
      this.inbox.set(conn, box);
      const snapshot = snapshotIn(message);
      if (snapshot === null) continue;
      snapshotTo.add(conn);
      if (stepSeq !== null && stepSeq !== snapshot.seq) {
        throw new Error("one step sent snapshots with two seq values");
      }
      stepSeq = snapshot.seq;
      const body = JSON.stringify(snapshot);
      const earlier = this.snapshotBySeq.get(snapshot.seq);
      if (earlier !== undefined && earlier !== body) {
        throw new Error(`seq ${snapshot.seq} was sent with two snapshots`);
      }
      this.snapshotBySeq.set(snapshot.seq, body);
      const last = this.lastSeqByConn.get(conn);
      if (last !== undefined && snapshot.seq <= last) {
        throw new Error(
          `seq went back on ${conn}: ${last} then ${snapshot.seq}`,
        );
      }
      this.lastSeqByConn.set(conn, snapshot.seq);
    }
    if (stepSeq !== null) {
      if (stepSeq <= this.highestSeq) {
        throw new Error(`seq ${stepSeq} reused after ${this.highestSeq}`);
      }
      this.highestSeq = stepSeq;
      if (this.persisted?.seq !== stepSeq) {
        throw new Error(`seq ${stepSeq} was sent before it was stored`);
      }
      for (const [conn, memberId] of out.runtime.bindings) {
        if (memberId !== null && !snapshotTo.has(conn)) {
          throw new Error(
            `bound connection ${conn} was not sent seq ${stepSeq}`,
          );
        }
      }
    }
    for (const { conn, code, reason } of out.close) {
      this.closed.set(conn, { code, reason });
    }
    return out;
  }

  open(conn: string, quietest: string | null = null): Output {
    return this.apply({ kind: "open", conn, quietest });
  }

  send(conn: string, message: ClientMessage): Output {
    return this.raw(conn, JSON.stringify(message));
  }

  raw(conn: string, data: string | null): Output {
    return this.apply({ kind: "message", conn, data });
  }

  close(conn: string): Output {
    return this.apply({ kind: "close", conn });
  }

  expire(): Output {
    return this.apply({ kind: "expire" });
  }

  /** The object is evicted while hibernating: memory is lost, sockets and storage are kept. */
  evict(): void {
    this.runtime = restore(
      roundTrip(this.persisted),
      [...this.runtime.bindings].map(([conn, memberId]) => ({
        conn,
        memberId,
      })),
      this.keepOut,
    );
  }

  /** The object crashes: memory and every socket are lost, storage is kept. */
  crash(): void {
    this.runtime = restore(roundTrip(this.persisted), [], this.keepOut);
  }

  /** What the durable record alone, plus the sockets still open, rebuilds. */
  rebuilt(): Runtime {
    return restore(
      roundTrip(this.persisted),
      [...this.runtime.bindings].map(([conn, memberId]) => ({
        conn,
        memberId,
      })),
      this.keepOut,
    );
  }

  last(conn: string): ServerMessage | undefined {
    return this.inbox.get(conn)?.at(-1);
  }

  lastSnapshot(conn: string): Snapshot | undefined {
    const box = this.inbox.get(conn) ?? [];
    for (let i = box.length - 1; i >= 0; i--) {
      const message = box[i];
      const snapshot = message === undefined ? null : snapshotIn(message);
      if (snapshot !== null) return snapshot;
    }
    return undefined;
  }

  /** Open a connection and join as a new member. Returns the member id. */
  join(conn: string, ctx: number, name: string): string {
    this.open(conn);
    this.send(conn, { t: "join", token: token(ctx), name });
    const reply = this.last(conn);
    if (reply?.t !== "welcome") {
      throw new Error(`join was not welcomed: ${JSON.stringify(reply)}`);
    }
    return reply.memberId;
  }
}

function snapshotIn(message: ServerMessage): Snapshot | null {
  if (message.t === "welcome") return message.snapshot;
  if (message.t === "snapshot") {
    const { t: _t, ...snapshot } = message;
    return snapshot;
  }
  return null;
}
