/**
 * The session reducer: one session's whole behaviour as a pure function.
 * Design: docs/designs/2026-12-23-rebuild-session-object.md, extended by
 * docs/designs/2026-12-26-two-person-midpoint.md and
 * docs/designs/2026-12-28-places-on-the-phone.md
 *
 * `step` takes the session as it is, one input and the time, and returns the
 * session as it becomes, what to send, which connections to close and whether
 * to write or delete the stored record. It reads no clock, makes no random
 * value and does no I/O, so every order of inputs can be replayed in a test.
 *
 * The rule it exists to keep: a member is removed only by a `leave` sent on a
 * connection bound to that member, by an `end` from any member, which ends the
 * session for everyone, or by the session's expiry.
 */
import { sphericalMiddle } from "./geo";
import { isKeptOut, type KeepOut } from "./keep-out";
import { heldPoint, originsOf, samePeople } from "./meeting";
import { estimateAt, isForNow } from "./places";
import { nameKey, parseClientMessage } from "./protocol";
import {
  CLOSE,
  LIMITS,
  PROTOCOL_VERSION,
  type ClientMessage,
  type Destination,
  type ErrorCode,
  type Estimate,
  type Meeting,
  type Member,
  type NearbyPlace,
  type NoMeeting,
  type Origin,
  type Proposal,
  type ServerMessage,
  type SessionState,
  type Snapshot,
  type Venue,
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
  /** Where no meeting point may be, however it was found. */
  readonly keepOut: KeepOut;
  /** Where someone gets no point at all when they stand there: outside the covered area, or where no route may go. */
  readonly noPeople: KeepOut;
}

export type Input =
  | { readonly kind: "create"; readonly code: string; readonly key: string }
  /** `quietest` is the connection not heard from for the longest. It makes room when the session holds all it may. */
  | {
      readonly kind: "open";
      readonly conn: string;
      readonly quietest?: string | null;
    }
  /** `data` is the text frame as received; null stands for a binary frame. */
  | {
      readonly kind: "message";
      readonly conn: string;
      readonly data: string | null;
    }
  | { readonly kind: "close"; readonly conn: string }
  /** What came of asking for a fair point for these people. Null when the service could not say. */
  | {
      readonly kind: "answer";
      readonly origins: readonly Origin[];
      readonly meeting: Meeting | null;
    }
  /** What came of asking for places beside this point. Null when the service could not say. */
  | {
      readonly kind: "places";
      readonly point: { readonly lat: number; readonly lng: number };
      readonly origins: readonly Origin[];
      readonly list: readonly NearbyPlace[] | null;
    }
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

/** Whether a place's door, or the street where a car is sent, lies in an area. */
function isShut(keepOut: KeepOut, place: NearbyPlace): boolean {
  return isKeptOut(keepOut, place) || isKeptOut(keepOut, place.stop);
}

/**
 * A stored session without what lies where no point may be: it was found, or
 * suggested, before the areas covered it. Forgetting the question has the point
 * asked for again.
 */
function clearedOf(state: SessionState, keepOut: KeepOut): SessionState {
  const { meeting, proposal, destination, places } = state;
  const isOut = (place: Proposal | Destination | null): boolean => {
    if (place === null) return false;
    const stop = place.venue?.stop;
    return (
      isKeptOut(keepOut, place) ||
      (stop !== undefined && isKeptOut(keepOut, stop))
    );
  };
  const [meetingOut, proposalOut, destinationOut] = [
    meeting?.kind === "point" && isKeptOut(keepOut, meeting),
    isOut(proposal),
    isOut(destination),
  ];
  const pointOut = meetingOut || proposalOut || destinationOut;
  const placesOut =
    meetingOut || places?.list.some((place) => isShut(keepOut, place)) === true;
  if (!pointOut && !placesOut) return state;
  return {
    ...state,
    // Phones tell one state from another by this number. It is stored with the
    // next change. Until then every reading of the record comes to the same.
    seq: state.seq + 1,
    asked: pointOut ? null : state.asked,
    meeting: meetingOut ? null : meeting,
    places: placesOut ? null : places,
    proposal: proposalOut ? null : proposal,
    destination: destinationOut ? null : destination,
  };
}

/**
 * Rebuild a session after its memory was lost: the stored record, and the
 * connections the platform kept open with the member each was bound to. A
 * binding to a member the record does not have comes back unbound.
 */
export function restore(
  state: SessionState | null,
  live: readonly { readonly conn: string; readonly memberId: string | null }[],
  keepOut: KeepOut,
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
  // Compatibility: a record from before there were places has none, and no venue.
  const { places, proposal, destination } = state;
  const record = {
    ...state,
    places: places ?? null,
    proposal: proposal && { ...proposal, venue: proposal.venue ?? null },
    destination: destination && {
      ...destination,
      venue: destination.venue ?? null,
    },
  };
  return { state: clearedOf(record, keepOut), bindings };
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
    meeting: state.meeting,
    places: state.places?.list ?? [],
    proposal: state.proposal,
    destination: state.destination,
  };
}

/** Apply one input. */
export function step(runtime: Runtime, input: Input, env: StepEnv): Output {
  const { state } = runtime;
  if (input.kind === "create")
    return create(runtime, input.code, input.key, env.now);
  if (state === null) return withoutSession(runtime, input);
  if (input.kind === "expire" || env.now >= state.expiresAt)
    return finish(runtime, "expired");
  const live = { state, bindings: runtime.bindings };
  switch (input.kind) {
    case "open":
      return open(live, input.conn, input.quietest ?? null, env.now);
    case "message":
      return message(live, input.conn, input.data, env);
    case "close":
      return close(live, input.conn, env.now);
    case "answer":
      return answer(live, input, env);
    case "places":
      return places(live, input, env);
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

function create(
  runtime: Runtime,
  code: string,
  key: string,
  now: number,
): Output {
  const ended =
    runtime.state !== null && now >= runtime.state.expiresAt
      ? finish(runtime, "expired")
      : null;
  if (runtime.state !== null && ended === null) {
    return { ...unchanged(runtime), created: false };
  }
  const state: SessionState = {
    v: 1,
    code,
    key,
    createdAt: now,
    expiresAt: now + LIMITS.lifetimeMs,
    seq: 0,
    nextMemberNo: 1,
    members: [],
    meeting: null,
    asked: null,
    places: null,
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

/** The session is over: everyone is told, and nothing of it is kept. */
function finish(runtime: Runtime, how: "expired" | "ended"): Output {
  const conns = [...runtime.bindings.keys()];
  return {
    runtime: NO_SESSION,
    send: conns.map((conn) => ({ conn, message: { t: how } })),
    close: conns.map((conn) => ({
      conn,
      code: CLOSE[how],
      reason: `session ${how}`,
    })),
    persist: false,
    wipe: runtime.state !== null,
  };
}

function open(
  live: Live,
  conn: string,
  quietest: string | null,
  now: number,
): Output {
  if (live.bindings.has(conn)) return unchanged(live);
  if (live.bindings.size >= LIMITS.connections) {
    return openInPlaceOf(live, conn, quietest, now);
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
 * A phone that lost its network leaves a socket behind that nobody closes. So
 * someone who comes back is never turned away for want of room: the connection
 * heard from longest ago goes, and its member stays.
 */
function openInPlaceOf(
  live: Live,
  conn: string,
  quietest: string | null,
  now: number,
): Output {
  const [oldest] = live.bindings.keys();
  const gone =
    quietest !== null && live.bindings.has(quietest) ? quietest : oldest;
  if (gone === undefined) return unchanged(live);
  const without = close(live, gone, now);
  const { state, bindings } = without.runtime;
  if (state === null) return without;
  const opened = open({ state, bindings }, conn, null, now);
  return {
    ...opened,
    send: [...without.send, ...opened.send],
    close: [
      {
        conn: gone,
        code: CLOSE.crowdedOut,
        reason: "a newer connection took its place",
      },
    ],
    persist: without.persist,
  };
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
  // A point is for the people who are placed. With fewer than two it is gone.
  const origins = originsOf(state);
  const placed = origins.length >= 2;
  // The last question holds places, and nobody's place outlives their leaving.
  const gone = state.asked?.origins.some(
    ({ id }) => !origins.some((origin) => origin.id === id),
  );
  const kept: SessionState = {
    ...state,
    ...(placed ? {} : { meeting: null }),
    ...(placed && gone !== true ? {} : { asked: null }),
    seq: state.seq + 1,
  };
  const runtime: Runtime = {
    state:
      kept.places === null || isForNow(kept, kept.places)
        ? kept
        : { ...kept, places: null },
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
  env: StepEnv,
): Output {
  if (!live.bindings.has(conn)) return unchanged(live);
  const parsed = parseClientMessage(data);
  if (!parsed.ok) return refuse(live, conn, parsed.error);
  const msg = parsed.value;
  if (msg.t === "join" || msg.t === "resume" || msg.t === "rejoin") {
    return handshake(live, conn, msg, env.now);
  }
  const memberId = live.bindings.get(conn) ?? null;
  const member = live.state.members.find((m) => m.id === memberId);
  if (memberId === null || member === undefined) {
    return refuse(live, conn, "not-joined");
  }
  return act(live, conn, member, msg, env);
}

/**
 * The listed place that is meant. The list may have changed under the finger:
 * then the id alone, or the coordinates alone, would name another place.
 */
function listedAt(
  { places }: SessionState,
  { lat, lng, placeId }: Extract<ClientMessage, { t: "propose" }>,
): NearbyPlace | undefined {
  return places?.list.find(
    (place) => place.id === placeId && place.lat === lat && place.lng === lng,
  );
}

/** What is known about a proposed place: that it is the current point, or one of the places listed beside it. */
function knownOf(
  state: SessionState,
  msg: Extract<ClientMessage, { t: "propose" }>,
): { readonly estimate: Estimate | null; readonly venue: Venue | null } {
  const { meeting } = state;
  if (meeting?.kind !== "point") return { estimate: null, venue: null };
  const point = { basis: meeting.basis, times: meeting.times };
  const listed = listedAt(state, msg);
  if (listed !== undefined) {
    const { kind, name, localName, stop, mapsQuery } = listed;
    return {
      estimate: estimateAt(point, listed),
      venue: { kind, name, localName, stop, mapsQuery },
    };
  }
  const isThePoint = meeting.lat === msg.lat && meeting.lng === msg.lng;
  return { estimate: isThePoint ? point : null, venue: null };
}

/** Why there is no point for these people, when one of them stands outside the covered area. */
export function outsideArea(
  origins: readonly Origin[],
  { now, noPeople }: Pick<StepEnv, "now" | "noPeople">,
): NoMeeting | null {
  const outside = origins.find((origin) => isKeptOut(noPeople, origin));
  if (outside === undefined) return null;
  return {
    kind: "none",
    reason: "outside-area",
    memberId: outside.id,
    at: now,
  };
}

function answer(
  live: Live,
  input: Extract<Input, { kind: "answer" }>,
  env: StepEnv,
): Output {
  const { state } = live;
  if (
    state.destination !== null ||
    !samePeople(originsOf(state), input.origins)
  ) {
    return unchanged(live);
  }
  const { now, keepOut } = env;
  // The service keeps out of the same areas. Should it ever not, that is no answer.
  const meeting =
    outsideArea(input.origins, env) ??
    (input.meeting?.kind === "point" && isKeptOut(keepOut, input.meeting)
      ? null
      : input.meeting);
  const asked = {
    origins: input.origins,
    at: now,
    failed: meeting === null,
  };
  if (meeting !== null) {
    return changed({ ...state, asked, meeting }, live.bindings, now);
  }
  // A travel-time point for the same people outlives a failed question.
  if (heldPoint(state.meeting, input.origins) !== null) {
    return changed({ ...state, asked }, live.bindings, now);
  }
  const middle = sphericalMiddle(input.origins);
  return changed(
    {
      ...state,
      asked,
      meeting:
        middle === null || isKeptOut(keepOut, middle)
          ? {
              kind: "none",
              reason: middle === null ? "no-fair-point" : "not-yet",
              memberId: null,
              at: now,
            }
          : {
              kind: "point",
              ...middle,
              basis: "straight-line",
              times: [],
              at: now,
            },
    },
    live.bindings,
    now,
  );
}

/** The list for the point on the screens. One for an earlier point, or for people as they no longer are, is dropped. */
function places(
  live: Live,
  { point, origins, list }: Extract<Input, { kind: "places" }>,
  { now, keepOut }: StepEnv,
): Output {
  const people = origins.map(({ id, mode }) => ({ id, mode }));
  if (!isForNow(live.state, { point, people })) return unchanged(live);
  return changed(
    {
      ...live.state,
      places: {
        point: { lat: point.lat, lng: point.lng },
        people,
        at: now,
        failed: list === null,
        // The service keeps out of the same areas. This is the second look.
        list: (list ?? []).filter((place) => !isShut(keepOut, place)),
      },
    },
    live.bindings,
    now,
  );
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
  { now, keepOut, noPeople }: StepEnv,
): Output {
  const { state, bindings } = live;
  switch (msg.t) {
    case "position": {
      const next = replaceMember(state, {
        ...member,
        position: {
          lat: msg.lat,
          lng: msg.lng,
          accuracyM: msg.accuracyM,
          at: now,
        },
      });
      // Back inside the covered area: one step is enough to look afresh.
      const isBack =
        member.position !== null &&
        isKeptOut(noPeople, member.position) &&
        !isKeptOut(noPeople, msg);
      return changed(isBack ? { ...next, asked: null } : next, bindings, now);
    }
    case "stopSharing":
      if (member.position === null) return unchanged(live);
      return changed(
        replaceMember(state, { ...member, position: null }),
        bindings,
        now,
      );
    case "mode":
      if (member.mode === msg.mode) return unchanged(live);
      // The proposed place was fair for the old mode, so the question goes too.
      return changed(
        {
          ...replaceMember(state, { ...member, mode: msg.mode }),
          proposal: null,
        },
        bindings,
        now,
      );
    case "propose":
      // A late tap: a place is agreed, and a new one starts with "Change".
      if (state.destination !== null) {
        return refuse(live, conn, "stale-proposal");
      }
      // Not on offer: a late tap on a point that is gone, or a place of one's own.
      if (isKeptOut(keepOut, msg)) return refuse(live, conn, "stale-proposal");
      // A place that left the list under the finger. Without its name, its street
      // and its minutes, the other person could not know what they agree to.
      if (msg.placeId !== undefined && listedAt(state, msg) === undefined) {
        return refuse(live, conn, "stale-proposal");
      }
      return changed(
        {
          ...state,
          proposal: {
            id: `p${state.seq + 1}`,
            by: member.id,
            at: now,
            lat: msg.lat,
            lng: msg.lng,
            ...knownOf(state, msg),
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
          // Nothing is looked for until it is unlocked, and it holds places.
          asked: null,
          destination: {
            lat: proposal.lat,
            lng: proposal.lng,
            proposedBy: proposal.by,
            acceptedBy: member.id,
            at: now,
            estimate: proposal.estimate,
            venue: proposal.venue,
          },
        },
        bindings,
        now,
      );
    }
    case "withdraw":
      if (state.proposal === null || state.proposal.id !== msg.proposalId) {
        return refuse(live, conn, "stale-proposal");
      }
      return changed({ ...state, proposal: null }, bindings, now);
    case "unlock":
      if (state.destination === null) return unchanged(live);
      return changed({ ...state, destination: null }, bindings, now);
    case "end":
      return finish(live, "ended");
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
          proposal: state.proposal?.by === member.id ? null : state.proposal,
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
