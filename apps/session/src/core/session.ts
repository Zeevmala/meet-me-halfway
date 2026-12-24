/**
 * The session reducer: one session's whole behaviour as a pure function.
 * Design: docs/designs/2026-12-23-rebuild-session-object.md
 *
 * `step` takes the session as it is, one input and the time, and returns the
 * session as it becomes, what to send, which connections to close and whether
 * to write or delete the stored record. It reads no clock, makes no random
 * value and does no I/O, so every order of inputs can be replayed in a test.
 *
 * The rule it exists to keep: a member is removed only by a `leave` sent on a
 * connection bound to that member, or by the session's expiry.
 */
import { nameKey, parseClientMessage } from "./protocol";
import {
  CLOSE,
  LIMITS,
  PROTOCOL_VERSION,
  type ClientMessage,
  type ErrorCode,
  type Member,
  type ServerMessage,
  type SessionState,
  type Snapshot,
} from "./types";

/** A session in memory: the durable record, and which connection speaks for which member. */
export interface Runtime {
  readonly state: SessionState | null;
  /** Connection id to member id, or to null while the connection is unbound. Not durable. */
  readonly bindings: ReadonlyMap<string, string | null>;
}

export interface StepEnv {
  /** Milliseconds since the epoch, on the session object's clock. */
  readonly now: number;
}

export type Input =
  | { readonly kind: "create"; readonly code: string }
  | { readonly kind: "open"; readonly conn: string }
  /** `data` is the text frame as received; null stands for a binary frame. */
  | {
      readonly kind: "message";
      readonly conn: string;
      readonly data: string | null;
    }
  | { readonly kind: "close"; readonly conn: string }
  | { readonly kind: "expire" };

export interface Outgoing {
  readonly conn: string;
  readonly message: ServerMessage;
}

export interface Closing {
  readonly conn: string;
  readonly code: number;
  readonly reason: string;
}

export interface Output {
  readonly runtime: Runtime;
  readonly send: readonly Outgoing[];
  readonly close: readonly Closing[];
  /** The durable record changed and must be written before anything is sent. */
  readonly persist: boolean;
  /** The session ended: delete everything stored. */
  readonly wipe: boolean;
  /** For a `create` input: whether a session was created. */
  readonly created?: boolean;
}

const NO_SESSION: Runtime = { state: null, bindings: new Map() };

/**
 * Rebuild a session after its memory was lost: the stored record, and the
 * connections the platform kept open with the member each was bound to. A
 * binding to a member the record does not have comes back unbound.
 */
export function restore(
  state: SessionState | null,
  live: readonly { readonly conn: string; readonly memberId: string | null }[],
): Runtime {
  if (state === null) return NO_SESSION;
  const ids = new Set(state.members.map((member) => member.id));
  const bindings = new Map<string, string | null>();
  for (const { conn, memberId } of live) {
    bindings.set(
      conn,
      memberId !== null && ids.has(memberId) ? memberId : null,
    );
  }
  return { state, bindings };
}

/** The member a token speaks for, or null. */
export function memberForToken(
  state: SessionState,
  token: string,
): Member | null {
  return state.members.find((member) => member.tokens.includes(token)) ?? null;
}

/** The snapshot every bound connection is sent, or null when there is no session. */
export function snapshotOf(runtime: Runtime, now: number): Snapshot | null {
  const { state } = runtime;
  if (state === null) return null;
  const connected = new Set(runtime.bindings.values());
  return {
    seq: state.seq,
    now,
    code: state.code,
    expiresAt: state.expiresAt,
    members: state.members.map((member) => ({
      id: member.id,
      name: member.name,
      mode: member.mode,
      connected: connected.has(member.id),
      joinedAt: member.joinedAt,
      rejoinedAt: member.rejoinedAt,
      rejoinCount: member.rejoinCount,
      position: member.position,
    })),
    proposal: state.proposal,
    destination: state.destination,
  };
}

/** Apply one input. */
export function step(runtime: Runtime, input: Input, env: StepEnv): Output {
  const { state } = runtime;
  if (input.kind === "create") return create(runtime, input.code, env.now);
  if (state === null) return withoutSession(runtime, input);
  if (input.kind === "expire" || env.now >= state.expiresAt)
    return expire(runtime);
  const live = { state, bindings: runtime.bindings };
  switch (input.kind) {
    case "open":
      return open(live, input.conn);
    case "message":
      return message(live, input.conn, input.data, env.now);
    case "close":
      return close(live, input.conn, env.now);
  }
}

interface Live {
  readonly state: SessionState;
  readonly bindings: ReadonlyMap<string, string | null>;
}

function unchanged(runtime: Runtime, send: readonly Outgoing[] = []): Output {
  return { runtime, send, close: [], persist: false, wipe: false };
}

function refuse(runtime: Runtime, conn: string, code: ErrorCode): Output {
  return unchanged(runtime, [{ conn, message: { t: "error", code } }]);
}

function create(runtime: Runtime, code: string, now: number): Output {
  const ended =
    runtime.state !== null && now >= runtime.state.expiresAt
      ? expire(runtime)
      : null;
  if (runtime.state !== null && ended === null) {
    return { ...unchanged(runtime), created: false };
  }
  const state: SessionState = {
    v: 1,
    code,
    createdAt: now,
    expiresAt: now + LIMITS.lifetimeMs,
    seq: 0,
    nextMemberNo: 1,
    members: [],
    proposal: null,
    destination: null,
  };
  return {
    runtime: { state, bindings: new Map() },
    send: ended?.send ?? [],
    close: ended?.close ?? [],
    persist: true,
    wipe: false,
    created: true,
  };
}

function withoutSession(runtime: Runtime, input: Input): Output {
  if (input.kind !== "open" && input.kind !== "message") {
    return unchanged(runtime);
  }
  return {
    ...refuse(runtime, input.conn, "session-not-found"),
    close: [{ conn: input.conn, code: CLOSE.notFound, reason: "no session" }],
  };
}

function expire(runtime: Runtime): Output {
  const conns = [...runtime.bindings.keys()];
  return {
    runtime: NO_SESSION,
    send: conns.map((conn) => ({ conn, message: { t: "expired" } })),
    close: conns.map((conn) => ({
      conn,
      code: CLOSE.expired,
      reason: "session expired",
    })),
    persist: false,
    wipe: runtime.state !== null,
  };
}

function open(live: Live, conn: string): Output {
  if (live.bindings.has(conn)) return unchanged(live);
  if (live.bindings.size >= LIMITS.connections) {
    return {
      ...refuse(live, conn, "too-many-connections"),
      close: [
        {
          conn,
          code: CLOSE.tooManyConnections,
          reason: "too many connections",
        },
      ],
    };
  }
  const bindings = new Map(live.bindings).set(conn, null);
  const hello: ServerMessage = {
    t: "hello",
    v: PROTOCOL_VERSION,
    roster: live.state.members.map(({ id, name }) => ({ id, name })),
    full: live.state.members.length >= LIMITS.members,
  };
  return unchanged({ state: live.state, bindings }, [{ conn, message: hello }]);
}

/**
 * The output of a step that changed what a snapshot says: `seq` moves by one,
 * the record is written, and every bound connection is sent the snapshot. The
 * connection that just shook hands gets it inside its `welcome`.
 */
function changed(
  state: SessionState,
  bindings: ReadonlyMap<string, string | null>,
  now: number,
  welcome?: {
    readonly conn: string;
    readonly memberId: string;
    readonly serverBehind: boolean;
  },
  closing: readonly Closing[] = [],
  farewell: readonly Outgoing[] = [],
): Output {
  const runtime: Runtime = {
    state: { ...state, seq: state.seq + 1 },
    bindings,
  };
  const snapshot = snapshotOf(runtime, now);
  const send: Outgoing[] = [...farewell];
  if (snapshot !== null) {
    for (const [conn, memberId] of bindings) {
      if (memberId === null) continue;
      send.push(
        welcome !== undefined && welcome.conn === conn
          ? {
              conn,
              message: {
                t: "welcome",
                memberId: welcome.memberId,
                serverBehind: welcome.serverBehind,
                snapshot,
              },
            }
          : { conn, message: { t: "snapshot", ...snapshot } },
      );
    }
  }
  return { runtime, send, close: closing, persist: true, wipe: false };
}

function close(live: Live, conn: string, now: number): Output {
  if (!live.bindings.has(conn)) return unchanged(live);
  const memberId = live.bindings.get(conn) ?? null;
  const bindings = new Map(live.bindings);
  bindings.delete(conn);
  const stillConnected =
    memberId === null || [...bindings.values()].includes(memberId);
  if (stillConnected) return unchanged({ state: live.state, bindings });
  return changed(live.state, bindings, now);
}

function message(
  live: Live,
  conn: string,
  data: string | null,
  now: number,
): Output {
  if (!live.bindings.has(conn)) return unchanged(live);
  const parsed = parseClientMessage(data);
  if (!parsed.ok) return refuse(live, conn, parsed.error);
  const msg = parsed.value;
  if (msg.t === "join" || msg.t === "resume" || msg.t === "rejoin") {
    return handshake(live, conn, msg, now);
  }
  const memberId = live.bindings.get(conn) ?? null;
  const member = live.state.members.find((m) => m.id === memberId);
  if (memberId === null || member === undefined) {
    return refuse(live, conn, "not-joined");
  }
  return act(live, conn, member, msg, now);
}

type Handshake = Extract<ClientMessage, { t: "join" | "resume" | "rejoin" }>;

function handshake(
  live: Live,
  conn: string,
  msg: Handshake,
  now: number,
): Output {
  const { state } = live;
  const serverBehind =
    msg.t === "resume" && msg.lastSeq !== undefined && msg.lastSeq > state.seq;
  const bind = (next: SessionState, memberId: string): Output =>
    changed(next, new Map(live.bindings).set(conn, memberId), now, {
      conn,
      memberId,
      serverBehind,
    });

  // A token the session already knows always answers as that token's member.
  const owner = memberForToken(state, msg.token);
  if (owner !== null) return bind(state, owner.id);

  switch (msg.t) {
    case "resume":
      return refuse(live, conn, "unknown-token");
    case "join": {
      if (state.members.length >= LIMITS.members) {
        return refuse(live, conn, "session-full");
      }
      const key = nameKey(msg.name);
      if (state.members.some((member) => nameKey(member.name) === key)) {
        return refuse(live, conn, "name-taken");
      }
      const member: Member = {
        id: `m${state.nextMemberNo}`,
        name: msg.name,
        mode: msg.mode ?? "driving",
        joinedAt: now,
        rejoinedAt: null,
        rejoinCount: 0,
        position: null,
        tokens: [msg.token],
      };
      return bind(
        {
          ...state,
          nextMemberNo: state.nextMemberNo + 1,
          members: [...state.members, member],
        },
        member.id,
      );
    }
    case "rejoin": {
      const member = state.members.find((m) => m.id === msg.memberId);
      if (member === undefined) return refuse(live, conn, "unknown-member");
      const [joinToken, ...rejoinTokens] = member.tokens;
      const tokens = [
        ...(joinToken === undefined ? [] : [joinToken]),
        ...[...rejoinTokens, msg.token].slice(-LIMITS.rejoinTokens),
      ];
      return bind(
        replaceMember(state, {
          ...member,
          tokens,
          rejoinedAt: now,
          rejoinCount: member.rejoinCount + 1,
        }),
        member.id,
      );
    }
  }
}

function replaceMember(state: SessionState, member: Member): SessionState {
  return {
    ...state,
    members: state.members.map((m) => (m.id === member.id ? member : m)),
  };
}

type Action = Exclude<ClientMessage, Handshake>;

function act(
  live: Live,
  conn: string,
  member: Member,
  msg: Action,
  now: number,
): Output {
  const { state, bindings } = live;
  switch (msg.t) {
    case "position":
      return changed(
        replaceMember(state, {
          ...member,
          position: {
            lat: msg.lat,
            lng: msg.lng,
            accuracyM: msg.accuracyM,
            at: now,
          },
        }),
        bindings,
        now,
      );
    case "stopSharing":
      if (member.position === null) return unchanged(live);
      return changed(
        replaceMember(state, { ...member, position: null }),
        bindings,
        now,
      );
    case "mode":
      if (member.mode === msg.mode) return unchanged(live);
      return changed(
        replaceMember(state, { ...member, mode: msg.mode }),
        bindings,
        now,
      );
    case "propose":
      return changed(
        {
          ...state,
          proposal: {
            id: `p${state.seq + 1}`,
            by: member.id,
            at: now,
            lat: msg.lat,
            lng: msg.lng,
            label: msg.label ?? null,
          },
        },
        bindings,
        now,
      );
    case "accept": {
      const { proposal } = state;
      if (proposal === null || proposal.id !== msg.proposalId) {
        return refuse(live, conn, "stale-proposal");
      }
      if (proposal.by === member.id && state.members.length > 1) {
        return refuse(live, conn, "own-proposal");
      }
      return changed(
        {
          ...state,
          proposal: null,
          destination: {
            lat: proposal.lat,
            lng: proposal.lng,
            label: proposal.label,
            proposedBy: proposal.by,
            acceptedBy: member.id,
            at: now,
          },
        },
        bindings,
        now,
      );
    }
    case "unlock":
      if (state.destination === null) return unchanged(live);
      return changed({ ...state, destination: null }, bindings, now);
    case "leave": {
      const theirs = [...bindings]
        .filter(([, memberId]) => memberId === member.id)
        .map(([c]) => c);
      const rest = new Map(bindings);
      for (const c of theirs) rest.delete(c);
      return changed(
        {
          ...state,
          members: state.members.filter((m) => m.id !== member.id),
        },
        rest,
        now,
        undefined,
        theirs.map((c) => ({ conn: c, code: CLOSE.left, reason: "left" })),
        theirs.map((c) => ({ conn: c, message: { t: "left" } })),
      );
    }
  }
}
