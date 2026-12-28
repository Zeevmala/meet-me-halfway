/**
 * Model-based test of the session reducer (factory playbook: state machines).
 *
 * The model holds only what a person would notice: who is a member, under
 * which name, with which position and mode; which browser context speaks for
 * whom; the meeting point; what is proposed and what is locked; and `seq`. Commands are the real
 * inputs, in orders nobody would write down by hand. After each one the
 * reducer must agree with the model, and the durable record alone must
 * rebuild the same state. `Sim` checks the snapshot rules on every step.
 */
import * as fc from "fast-check";
import { expect, it } from "vitest";
import { sphericalMiddle } from "../../src/core/geo";
import { type KeepOut, readKeepOut } from "../../src/core/keep-out";
import { nameKey } from "../../src/core/protocol";
import { memberForToken, snapshotOf } from "../../src/core/session";
import {
  CLOSE,
  LIMITS,
  TRAVEL_MODES,
  type ClientMessage,
  type Basis,
  type ErrorCode,
  type Meeting,
  type NearbyPlace,
  type Origin,
  type TravelMode,
} from "../../src/core/types";
import { KEY, Sim, token } from "./sim";

const CONTEXTS = 24;
const NAMES = [
  "Dana",
  "Noa",
  "Avi",
  "Lior",
  "Maya",
  "Tal",
  "Omer",
  "Shira",
  "Yael",
  "Ron",
  " dana ",
  "NOA",
];

interface ModelMember {
  name: string;
  mode: TravelMode;
  position: { lat: number; lng: number; accuracyM: number } | null;
  rejoinCount: number;
  /** Browser contexts whose token speaks for this member. The join context first. */
  contexts: number[];
}

interface ModelPlace {
  lat: number;
  lng: number;
  /** The listed place it is. */
  venue: string | null;
}

interface ModelPoint {
  lat: number;
  lng: number;
  basis: Basis;
  /** Member id and mode of everyone the point has a time for. */
  timed: string[];
}

interface ModelListed {
  point: { lat: number; lng: number };
  /** Member id and mode of everyone it was worked out for. */
  timed: string[];
  place: { id: string; lat: number; lng: number };
}

interface Model {
  members: Map<string, ModelMember>;
  nextMemberNo: number;
  /** Connections the object holds open, and the member each is bound to. */
  conns: Map<string, string | null>;
  /** Connections whose phone has gone without the object being told. */
  abandoned: Set<string>;
  lastMessage: Map<string, ClientMessage>;
  nextConn: number;
  /** The point shown. `none` when the service said there is none. */
  meeting: ModelPoint | "none" | null;
  /** The people a search now running was started for. */
  inFlight: Origin[] | null;
  /** The place listed beside the point, and the point and people it is for. */
  listed: ModelListed | null;
  /** The point and people a question about places now running is for. */
  placesInFlight: { point: ModelPoint; origins: Origin[] } | null;
  proposal: (ModelPlace & { id: string; by: string; timed: string[] }) | null;
  destination: (ModelPlace & { timed: string[] }) | null;
  seq: number;
  elapsed: number;
}

interface Real {
  sim: Sim;
}

/**
 * How often the generated runs reached the situations the test is for. A
 * model-based test that only ever opens and closes passes without checking
 * anything, so the test fails if any of these stays at zero.
 */
const reached = {
  twoOrMoreMembers: 0,
  sessionFull: 0,
  boundConnectionMovedToAnotherMember: 0,
  handshakeRepeatedAfterLostReply: 0,
  rejoinDroppedAnOlderRejoinToken: 0,
  resumedWhileOldConnectionThoughtOpen: 0,
  replacedProposalRefused: 0,
  destinationLocked: 0,
  left: 0,
  duplicateDelivered: 0,
  evictedWithBoundConnections: 0,
  crashedWithPositions: 0,
  answerApplied: 0,
  answerDroppedAsTooLate: 0,
  standInShown: 0,
  travelTimePointKeptThroughAFailure: 0,
  proposalOfTheCurrentPoint: 0,
  proposalOfAListedPlace: 0,
  suggestionNoLongerListedRefused: 0,
  placesListed: 0,
  placesDroppedAsTooLate: 0,
  listGoneWithItsPoint: 0,
  proposalWithdrawn: 0,
  proposalClearedByAModeChange: 0,
  memberCrowdedOut: 0,
  endedForEveryone: 0,
  answerInAnAreaRefused: 0,
  suggestionInAnAreaRefused: 0,
  suggestionWhileAgreedRefused: 0,
  noStandInWhereItMayNotBe: 0,
  nothingForSomeoneOutside: 0,
};

/**
 * In these runs no point may lie west of Greenwich, the poles left out of it.
 * South of the equator an area says so, and north of it the covered area ends.
 */
const SOUTH_WEST = {
  type: "Polygon",
  coordinates: [
    [
      [-180, -89],
      [0, -89],
      [0, 0],
      [-180, 0],
      [-180, -89],
    ],
  ],
};
/** A ring a little larger than the globe, so that its edge is inside. */
const upTo = (north: number): [number, number][] => [
  [-181, -91],
  [181, -91],
  [181, north],
  [-181, north],
  [-181, -91],
];
const NORTH_WEST: [number, number][] = [
  [-180, 0],
  [0, 0],
  [0, 89],
  [-180, 89],
  [-180, 0],
];
const KEEP_OUT: KeepOut = {
  ...readKeepOut({
    type: "FeatureCollection",
    features: [{ type: "Feature", properties: {}, geometry: SOUTH_WEST }],
  }),
  within: [[upTo(91), NORTH_WEST]],
};
/** Nobody gets a point who stands this far north. */
const NO_PEOPLE_FROM = 80;
const NO_PEOPLE: KeepOut = { polygons: [], within: [[upTo(NO_PEOPLE_FROM)]] };
const inTheWest = (place: { lat: number; lng: number }): boolean =>
  place.lng < 0 && place.lng >= -180 && place.lat >= -89 && place.lat < 89;

function placed(m: Model): Origin[] {
  return [...m.members].flatMap(([id, { mode, position }]) =>
    position === null
      ? []
      : [{ id, lat: position.lat, lng: position.lng, mode }],
  );
}

function travellers(origins: readonly Origin[]): string[] {
  return origins.map(({ id, mode }) => `${id} ${mode}`).sort();
}

/** Whether these people and this point are what the screens show, with nothing agreed. */
function isShown(
  m: Model,
  point: { lat: number; lng: number },
  timed: readonly string[],
): boolean {
  return (
    m.destination === null &&
    m.meeting !== null &&
    m.meeting !== "none" &&
    m.meeting.basis === "free-flow" &&
    m.meeting.lat === point.lat &&
    m.meeting.lng === point.lng &&
    [...m.meeting.timed].sort().join() === [...timed].sort().join() &&
    travellers(placed(m)).join() === [...timed].sort().join()
  );
}

function ownerOf(m: Model, ctx: number): string | null {
  for (const [id, member] of m.members) {
    if (member.contexts.includes(ctx)) return id;
  }
  return null;
}

function usable(m: Model): string[] {
  return [...m.conns.keys()].filter((conn) => !m.abandoned.has(conn));
}

function pick<T>(items: readonly T[], index: number): T | undefined {
  return items[index % items.length];
}

function isConnected(m: Model, memberId: string): boolean {
  return [...m.conns.values()].includes(memberId);
}

function displayName(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

/** What the model says a message does. Returns the error the object must answer, or null. */
function transition(
  m: Model,
  conn: string,
  message: ClientMessage,
): ErrorCode | null {
  const bound = m.conns.get(conn) ?? null;
  switch (message.t) {
    case "join":
    case "resume":
    case "rejoin": {
      const ctx = Number(/^ctx(\d+)/.exec(message.token)?.[1] ?? -1);
      let memberId = ownerOf(m, ctx);
      if (memberId === null) {
        if (message.t === "resume") return "unknown-token";
        if (message.t === "join") {
          if (m.members.size >= LIMITS.members) {
            reached.sessionFull += 1;
            return "session-full";
          }
          const key = nameKey(displayName(message.name));
          for (const member of m.members.values()) {
            if (nameKey(member.name) === key) return "name-taken";
          }
          memberId = `m${m.nextMemberNo++}`;
          m.members.set(memberId, {
            name: displayName(message.name),
            mode: message.mode ?? "driving",
            position: null,
            rejoinCount: 0,
            contexts: [ctx],
          });
        } else {
          const member = m.members.get(message.memberId);
          if (member === undefined) return "unknown-member";
          memberId = message.memberId;
          const [first, ...rest] = member.contexts;
          if (rest.length >= LIMITS.rejoinTokens) {
            reached.rejoinDroppedAnOlderRejoinToken += 1;
          }
          member.contexts = [
            ...(first === undefined ? [] : [first]),
            ...[...rest, ctx].slice(-LIMITS.rejoinTokens),
          ];
          member.rejoinCount += 1;
        }
      }
      if (
        [...m.conns].some(
          ([other, bound]) =>
            other !== conn && bound === memberId && m.abandoned.has(other),
        )
      ) {
        reached.resumedWhileOldConnectionThoughtOpen += 1;
      }
      if (bound !== null && bound !== memberId) {
        reached.boundConnectionMovedToAnotherMember += 1;
      }
      m.conns.set(conn, memberId);
      m.seq += 1;
      if (m.members.size >= 2) reached.twoOrMoreMembers += 1;
      return null;
    }
    default:
      break;
  }
  if (bound === null) return "not-joined";
  const member = m.members.get(bound);
  if (member === undefined) throw new Error("model: bound to a missing member");
  switch (message.t) {
    case "position":
      member.position = {
        lat: message.lat,
        lng: message.lng,
        accuracyM: message.accuracyM,
      };
      m.seq += 1;
      return null;
    case "stopSharing":
      if (member.position !== null) {
        member.position = null;
        m.seq += 1;
      }
      return null;
    case "mode":
      if (member.mode !== message.mode) {
        member.mode = message.mode;
        if (m.proposal !== null) reached.proposalClearedByAModeChange += 1;
        m.proposal = null;
        m.seq += 1;
      }
      return null;
    case "propose": {
      if (m.destination !== null) {
        reached.suggestionWhileAgreedRefused += 1;
        return "stale-proposal";
      }
      if (inTheWest(message)) {
        reached.suggestionInAnAreaRefused += 1;
        return "stale-proposal";
      }
      const listed = m.listed?.place;
      const isListed =
        listed !== undefined &&
        listed.id === message.placeId &&
        listed.lat === message.lat &&
        listed.lng === message.lng;
      if (message.placeId !== undefined && !isListed) {
        reached.suggestionNoLongerListedRefused += 1;
        return "stale-proposal";
      }
      m.seq += 1;
      const isThePoint =
        m.meeting !== null &&
        m.meeting !== "none" &&
        m.meeting.lat === message.lat &&
        m.meeting.lng === message.lng;
      if (isThePoint) reached.proposalOfTheCurrentPoint += 1;
      if (isListed) reached.proposalOfAListedPlace += 1;
      m.proposal = {
        id: `p${m.seq}`,
        by: bound,
        lat: message.lat,
        lng: message.lng,
        venue: isListed ? listed.id : null,
        timed:
          (isThePoint || isListed) && m.meeting !== null && m.meeting !== "none"
            ? m.meeting.timed
            : [],
      };
      return null;
    }
    case "accept": {
      if (m.proposal === null || m.proposal.id !== message.proposalId) {
        if (m.proposal !== null && m.proposal.by !== bound) {
          reached.replacedProposalRefused += 1;
        }
        return "stale-proposal";
      }
      if (m.proposal.by === bound && m.members.size > 1) return "own-proposal";
      const { lat, lng, venue, timed } = m.proposal;
      m.destination = { lat, lng, venue, timed };
      m.proposal = null;
      reached.destinationLocked += 1;
      m.seq += 1;
      return null;
    }
    case "withdraw":
      if (m.proposal === null || m.proposal.id !== message.proposalId) {
        return "stale-proposal";
      }
      m.proposal = null;
      reached.proposalWithdrawn += 1;
      m.seq += 1;
      return null;
    case "unlock":
      if (m.destination !== null) {
        m.destination = null;
        m.seq += 1;
      }
      return null;
    case "end":
      throw new Error("model: only EndCmd ends a session");
    case "leave":
      reached.left += 1;
      m.members.delete(bound);
      if (m.proposal?.by === bound) m.proposal = null;
      for (const [other, memberId] of [...m.conns]) {
        if (memberId === bound) {
          m.conns.delete(other);
          m.abandoned.delete(other);
          m.lastMessage.delete(other);
        }
      }
      m.seq += 1;
      return null;
  }
}

/** Send one message to the reducer and the model, and hold the reducer to the model's answer. Returns that answer's error, or null. */
function deliver(
  m: Model,
  r: Real,
  conn: string,
  message: ClientMessage,
): ErrorCode | null {
  const expected = transition(m, conn, message);
  r.sim.send(conn, message);
  const reply = r.sim.last(conn);
  if (expected !== null) {
    expect(reply, JSON.stringify(message)).toEqual({
      t: "error",
      code: expected,
    });
  } else if (message.t === "leave") {
    expect(reply).toEqual({ t: "left" });
    expect(r.sim.closed.get(conn)?.code).toBe(CLOSE.left);
  } else if (
    message.t === "join" ||
    message.t === "resume" ||
    message.t === "rejoin"
  ) {
    expect(reply, JSON.stringify(message)).toMatchObject({
      t: "welcome",
      memberId: m.conns.get(conn),
      serverBehind: false,
    });
  }
  if (m.conns.has(conn)) m.lastMessage.set(conn, message);
  return expected;
}

function timedIn(
  times: readonly { memberId: string; mode: TravelMode }[] | undefined,
): string[] {
  return (times ?? []).map(({ memberId, mode }) => `${memberId} ${mode}`);
}

function assertAgrees(m: Model, r: Real): void {
  const { sim } = r;
  // A point is for the people who are placed: with fewer than two there is none.
  if (placed(m).length < 2) m.meeting = null;
  // A list is for one point and the people it was worked out for.
  if (m.listed !== null && !isShown(m, m.listed.point, m.listed.timed)) {
    reached.listGoneWithItsPoint += 1;
    m.listed = null;
  }
  const state = sim.runtime.state;
  if (state === null) throw new Error("the session vanished");

  expect(
    state.members.map((member) => ({
      id: member.id,
      name: member.name,
      mode: member.mode,
      position:
        member.position === null
          ? null
          : {
              lat: member.position.lat,
              lng: member.position.lng,
              accuracyM: member.position.accuracyM,
            },
      rejoinCount: member.rejoinCount,
    })),
  ).toEqual(
    [...m.members].map(([id, member]) => ({
      id,
      name: member.name,
      mode: member.mode,
      position: member.position,
      rejoinCount: member.rejoinCount,
    })),
  );
  expect(state.members.length).toBeLessThanOrEqual(LIMITS.members);
  expect(
    new Set(state.members.map((member) => nameKey(member.name))).size,
  ).toBe(state.members.length);

  for (let ctx = 0; ctx < CONTEXTS; ctx++) {
    expect(
      memberForToken(state, token(ctx))?.id ?? null,
      `context ${ctx}`,
    ).toBe(ownerOf(m, ctx));
  }

  expect(new Map(sim.runtime.bindings)).toEqual(m.conns);
  expect(
    snapshotOf(sim.runtime, sim.now)?.members.map((member) => member.connected),
  ).toEqual([...m.members.keys()].map((id) => isConnected(m, id)));

  expect(state.seq).toBe(m.seq);
  expect(
    state.proposal === null
      ? null
      : {
          id: state.proposal.id,
          by: state.proposal.by,
          lat: state.proposal.lat,
          lng: state.proposal.lng,
          venue: state.proposal.venue?.mapsQuery ?? null,
          timed: timedIn(state.proposal.estimate?.times),
        },
  ).toEqual(m.proposal);
  expect(
    state.destination === null
      ? null
      : {
          lat: state.destination.lat,
          lng: state.destination.lng,
          venue: state.destination.venue?.mapsQuery ?? null,
          timed: timedIn(state.destination.estimate?.times),
        },
  ).toEqual(m.destination);
  const { meeting } = state;
  expect(
    meeting === null || meeting.kind === "none"
      ? (meeting?.kind ?? null)
      : {
          lat: meeting.lat,
          lng: meeting.lng,
          basis: meeting.basis,
          timed: timedIn(meeting.times),
        },
  ).toEqual(m.meeting);

  expect(
    snapshotOf(sim.runtime, sim.now)?.places.map(({ id, lat, lng }) => ({
      id,
      lat,
      lng,
    })),
  ).toEqual(m.listed === null ? [] : [m.listed.place]);

  // Nothing secret is in what phones are sent.
  const sent = JSON.stringify(snapshotOf(sim.runtime, sim.now));
  expect(sent).not.toContain(KEY);
  expect(sent).not.toContain("ctx");

  expect(sim.rebuilt()).toEqual(sim.runtime);
}

type Cmd = fc.Command<Model, Real>;

/** Nobody is turned away for want of room: the quietest connection makes way, and its member stays. */
class OpenCmd implements Cmd {
  constructor(private readonly quietIndex: number) {}
  check(): boolean {
    return true;
  }
  run(m: Model, r: Real): void {
    const conn = `c${m.nextConn++}`;
    const quietest = pick([...m.conns.keys()], this.quietIndex) ?? null;
    r.sim.open(conn, quietest);
    if (m.conns.size >= LIMITS.connections && quietest !== null) {
      const bound = m.conns.get(quietest) ?? null;
      m.conns.delete(quietest);
      m.abandoned.delete(quietest);
      m.lastMessage.delete(quietest);
      if (bound !== null && !isConnected(m, bound)) {
        m.seq += 1;
        reached.memberCrowdedOut += 1;
      }
      expect(r.sim.closed.get(quietest)?.code).toBe(CLOSE.crowdedOut);
    }
    expect(r.sim.last(conn)).toEqual({
      t: "hello",
      v: 1,
      roster: [...m.members].map(([id, member]) => ({
        id,
        name: member.name,
      })),
      full: m.members.size >= LIMITS.members,
    });
    m.conns.set(conn, null);
    assertAgrees(m, r);
  }
  toString(): string {
    return `open(quietest ${this.quietIndex})`;
  }
}

/** A handshake. With `replyLost`, the phone never sees the answer and sends the same message again on a new connection. */
class HandshakeCmd implements Cmd {
  constructor(
    private readonly kind: "join" | "resume" | "rejoin",
    private readonly connIndex: number,
    private readonly ctx: number,
    private readonly nameIndex: number,
    private readonly memberIndex: number,
    private readonly replyLost: boolean,
  ) {}
  check(m: Model): boolean {
    return usable(m).length > 0 && m.conns.size < LIMITS.connections;
  }
  private message(m: Model): ClientMessage {
    const tok = token(this.ctx);
    if (this.kind === "join") {
      return {
        t: "join",
        token: tok,
        name: pick(NAMES, this.nameIndex) ?? "Dana",
      };
    }
    if (this.kind === "resume") return { t: "resume", token: tok };
    const ids = [...m.members.keys(), "m999"];
    return {
      t: "rejoin",
      token: tok,
      memberId: pick(ids, this.memberIndex) ?? "m999",
    };
  }
  run(m: Model, r: Real): void {
    const conn = pick(usable(m), this.connIndex);
    if (conn === undefined) return;
    const message = this.message(m);
    const refused = deliver(m, r, conn, message);
    assertAgrees(m, r);
    if (!this.replyLost) return;

    const before = m.conns.get(conn) ?? null;
    const became = refused === null ? before : null;
    r.sim.close(conn);
    m.conns.delete(conn);
    m.lastMessage.delete(conn);
    if (before !== null && !isConnected(m, before)) m.seq += 1;
    assertAgrees(m, r);

    const retry = `c${m.nextConn++}`;
    r.sim.open(retry);
    m.conns.set(retry, null);
    deliver(m, r, retry, message);
    if (became !== null) {
      expect(
        m.conns.get(retry),
        "a repeated handshake is the same member",
      ).toBe(became);
      reached.handshakeRepeatedAfterLostReply += 1;
    }
    assertAgrees(m, r);
  }
  toString(): string {
    return `${this.kind}(conn ${this.connIndex}, ctx ${this.ctx}, name ${this.nameIndex}, member ${this.memberIndex}${this.replyLost ? ", reply lost" : ""})`;
  }
}

class MessageCmd implements Cmd {
  constructor(
    private readonly connIndex: number,
    private readonly build: (m: Model) => ClientMessage,
    private readonly label: string,
  ) {}
  check(m: Model): boolean {
    return usable(m).length > 0;
  }
  run(m: Model, r: Real): void {
    const conn = pick(usable(m), this.connIndex);
    if (conn === undefined) return;
    deliver(m, r, conn, this.build(m));
    assertAgrees(m, r);
  }
  toString(): string {
    return `${this.label}(conn ${this.connIndex})`;
  }
}

class DuplicateCmd implements Cmd {
  constructor(private readonly connIndex: number) {}
  check(m: Model): boolean {
    return m.lastMessage.size > 0;
  }
  run(m: Model, r: Real): void {
    const conn = pick([...m.lastMessage.keys()], this.connIndex);
    const message = conn === undefined ? undefined : m.lastMessage.get(conn);
    if (conn === undefined || message === undefined) return;
    reached.duplicateDelivered += 1;
    deliver(m, r, conn, message);
    assertAgrees(m, r);
  }
  toString(): string {
    return `deliver the last message again(conn ${this.connIndex})`;
  }
}

class GarbageCmd implements Cmd {
  constructor(
    private readonly connIndex: number,
    private readonly data: string | null,
  ) {}
  check(m: Model): boolean {
    return usable(m).length > 0;
  }
  run(m: Model, r: Real): void {
    const conn = pick(usable(m), this.connIndex);
    if (conn === undefined) return;
    const out = r.sim.raw(conn, this.data);
    expect(out.persist).toBe(false);
    expect(r.sim.last(conn)).toMatchObject({ t: "error" });
    assertAgrees(m, r);
  }
  toString(): string {
    return `garbage(conn ${this.connIndex})`;
  }
}

class CloseCmd implements Cmd {
  constructor(private readonly connIndex: number) {}
  check(m: Model): boolean {
    return m.conns.size > 0;
  }
  run(m: Model, r: Real): void {
    const conn = pick([...m.conns.keys()], this.connIndex);
    if (conn === undefined) return;
    const bound = m.conns.get(conn) ?? null;
    r.sim.close(conn);
    m.conns.delete(conn);
    m.abandoned.delete(conn);
    m.lastMessage.delete(conn);
    if (bound !== null && !isConnected(m, bound)) m.seq += 1;
    assertAgrees(m, r);
  }
  toString(): string {
    return `close(conn ${this.connIndex})`;
  }
}

/** The phone goes away and the object is never told: the connection stays bound. */
class AbandonCmd implements Cmd {
  constructor(private readonly connIndex: number) {}
  check(m: Model): boolean {
    return usable(m).length > 0;
  }
  run(m: Model, r: Real): void {
    const conn = pick(usable(m), this.connIndex);
    if (conn === undefined) return;
    m.abandoned.add(conn);
    m.lastMessage.delete(conn);
    assertAgrees(m, r);
  }
  toString(): string {
    return `abandon(conn ${this.connIndex})`;
  }
}

class TickCmd implements Cmd {
  constructor(private readonly ms: number) {}
  check(m: Model): boolean {
    return m.elapsed + this.ms < LIMITS.lifetimeMs;
  }
  run(m: Model, r: Real): void {
    m.elapsed += this.ms;
    r.sim.now += this.ms;
    assertAgrees(m, r);
  }
  toString(): string {
    return `tick(${this.ms} ms)`;
  }
}

class EvictCmd implements Cmd {
  check(): boolean {
    return true;
  }
  run(m: Model, r: Real): void {
    if ([...m.conns.values()].some((bound) => bound !== null)) {
      reached.evictedWithBoundConnections += 1;
    }
    r.sim.evict();
    assertAgrees(m, r);
  }
  toString(): string {
    return "evict";
  }
}

/** One member ends it: every connection is told, nothing is kept, and the run goes on in a new session. */
class EndCmd implements Cmd {
  constructor(private readonly connIndex: number) {}
  check(m: Model): boolean {
    return usable(m).some((conn) => m.conns.get(conn) != null);
  }
  run(m: Model, r: Real): void {
    const bound = usable(m).filter((conn) => m.conns.get(conn) != null);
    const conn = pick(bound, this.connIndex);
    if (conn === undefined) return;
    r.sim.send(conn, { t: "end" });
    for (const each of m.conns.keys()) {
      expect(r.sim.last(each)).toEqual({ t: "ended" });
      expect(r.sim.closed.get(each)?.code).toBe(CLOSE.ended);
    }
    expect(r.sim.runtime).toEqual({ state: null, bindings: new Map() });
    expect(r.sim.persisted).toBeNull();
    r.sim.open("late");
    expect(r.sim.last("late")).toEqual({
      t: "error",
      code: "session-not-found",
    });
    reached.endedForEveryone += 1;
    const fresh = setupTwoPeople();
    Object.assign(m, fresh.model);
    r.sim = fresh.real.sim;
  }
  toString(): string {
    return `end(conn ${this.connIndex})`;
  }
}

class CrashCmd implements Cmd {
  check(): boolean {
    return true;
  }
  run(m: Model, r: Real): void {
    if ([...m.members.values()].some((member) => member.position !== null)) {
      reached.crashedWithPositions += 1;
    }
    r.sim.crash();
    m.conns.clear();
    m.abandoned.clear();
    m.lastMessage.clear();
    assertAgrees(m, r);
  }
  toString(): string {
    return "crash";
  }
}

/** The object starts looking for a point for the people placed now. Nothing is stored. */
class AskCmd implements Cmd {
  check(m: Model): boolean {
    return m.inFlight === null && placed(m).length >= 2;
  }
  run(m: Model): void {
    m.inFlight = placed(m);
  }
  toString(): string {
    return "ask";
  }
}

/** The search that was running ends, whatever happened in the session since it began. */
class AnswerCmd implements Cmd {
  constructor(
    private readonly outcome: "found" | "none" | "failed",
    private readonly lat: number,
    private readonly lng: number,
  ) {}
  check(m: Model): boolean {
    return m.inFlight !== null;
  }
  run(m: Model, r: Real): void {
    const origins = m.inFlight ?? [];
    m.inFlight = null;
    const asked = travellers(origins);
    const at = r.sim.now;
    const meeting: Meeting | null =
      this.outcome === "failed"
        ? null
        : this.outcome === "none"
          ? { kind: "none", reason: "no-fair-point", memberId: null, at }
          : {
              kind: "point",
              lat: this.lat,
              lng: this.lng,
              basis: "free-flow",
              times: origins.map(({ id, mode }) => ({
                memberId: id,
                mode,
                seconds: 600,
              })),
              at,
            };
    r.sim.apply({ kind: "answer", origins, meeting });

    if (
      m.destination !== null ||
      JSON.stringify(travellers(placed(m))) !== JSON.stringify(asked)
    ) {
      reached.answerDroppedAsTooLate += 1;
    } else {
      m.seq += 1;
      reached.answerApplied += 1;
      const held = m.meeting;
      const refused = meeting?.kind === "point" && inTheWest(meeting);
      if (origins.some(({ lat }) => lat >= NO_PEOPLE_FROM)) {
        reached.nothingForSomeoneOutside += 1;
        m.meeting = "none";
        assertAgrees(m, r);
        return;
      }
      if (refused) reached.answerInAnAreaRefused += 1;
      if (meeting?.kind === "point" && !refused) {
        const { lat, lng, basis, times } = meeting;
        m.meeting = { lat, lng, basis, timed: timedIn(times) };
      } else if (meeting?.kind === "none") {
        m.meeting = "none";
      } else if (
        held !== null &&
        held !== "none" &&
        held.basis === "free-flow" &&
        JSON.stringify([...held.timed].sort()) === JSON.stringify(asked)
      ) {
        reached.travelTimePointKeptThroughAFailure += 1;
      } else {
        const middle = sphericalMiddle(origins);
        if (middle === null) throw new Error("model: no middle");
        if (inTheWest(middle)) {
          reached.noStandInWhereItMayNotBe += 1;
          m.meeting = "none";
        } else {
          reached.standInShown += 1;
          m.meeting = { ...middle, basis: "straight-line", timed: [] };
        }
      }
    }
    assertAgrees(m, r);
  }
  toString(): string {
    return `answer(${this.outcome})`;
  }
}

/** The object asks for places beside the point on the screens. Nothing is stored. */
class AskPlacesCmd implements Cmd {
  check(m: Model): boolean {
    return (
      m.placesInFlight === null &&
      m.meeting !== null &&
      m.meeting !== "none" &&
      isShown(m, m.meeting, m.meeting.timed)
    );
  }
  run(m: Model): void {
    if (m.meeting === null || m.meeting === "none") return;
    m.placesInFlight = { point: m.meeting, origins: placed(m) };
  }
  toString(): string {
    return "ask for places";
  }
}

let placeNo = 0;

/** The question about places ends, whatever happened in the session since. The point is as it was. */
class PlacesCmd implements Cmd {
  constructor(private readonly outcome: "found" | "empty" | "failed") {}
  check(m: Model): boolean {
    return m.placesInFlight !== null;
  }
  run(m: Model, r: Real): void {
    if (m.placesInFlight === null) return;
    const { point, origins } = m.placesInFlight;
    m.placesInFlight = null;
    const id = `osm:n${placeNo++}`;
    // CRS: a little to the north, turned back at the pole.
    const place = {
      id,
      lat: Math.min(90, point.lat + 0.001),
      lng: point.lng,
    };
    const listed: NearbyPlace = {
      ...place,
      kind: "bench",
      name: null,
      localName: null,
      stop: { lat: point.lat, lng: point.lng },
      mapsQuery: id,
      costs: origins.map((origin) => ({
        memberId: origin.id,
        extraSeconds: 60,
      })),
    };
    const list = { found: [listed], empty: [], failed: null }[this.outcome];
    r.sim.apply({ kind: "places", point, origins, list });
    if (isShown(m, point, travellers(origins))) {
      m.seq += 1;
      // The point is outside, and its neighbour a step north may not be.
      const isListed = this.outcome === "found" && !inTheWest(place);
      m.listed = isListed ? { point, timed: travellers(origins), place } : null;
      if (isListed) reached.placesListed += 1;
    } else {
      reached.placesDroppedAsTooLate += 1;
    }
    assertAgrees(m, r);
  }
  toString(): string {
    return `places(${this.outcome})`;
  }
}

const index = fc.nat({ max: 63 });
// Low-numbered contexts come up often, so many handshakes are by a context
// that already speaks for someone; the rest are contexts nobody has seen.
const ctx = fc.oneof(fc.nat({ max: 5 }), fc.nat({ max: CONTEXTS - 1 }));
// CRS: WGS84 degrees over the whole valid domain, poles and antimeridian included.
// Compatibility: JSON has no negative zero, so the generators do not make one.
const lat = fc.double({ min: -90, max: 90, noNaN: true }).map((x) => x + 0);
const lng = fc.double({ min: -180, max: 180, noNaN: true }).map((x) => x + 0);
const accuracyM = fc.double({ min: 0, max: 5000, noNaN: true });

// Joins mostly come from contexts nobody has seen, so sessions fill up.
// Rejoins mostly come from such contexts too and mostly aim at the first
// member, so one member collects more rejoin tokens than are kept.
const freshCtx = fc.oneof(
  { weight: 1, arbitrary: ctx },
  { weight: 3, arbitrary: fc.nat({ max: CONTEXTS - 1 }) },
);
const firstMember = fc.oneof(
  { weight: 3, arbitrary: fc.constant(0) },
  { weight: 1, arbitrary: index },
);

function handshake(kind: "join" | "resume" | "rejoin"): fc.Arbitrary<Cmd> {
  return fc
    .tuple(
      index,
      kind === "resume" ? ctx : freshCtx,
      index,
      kind === "rejoin" ? firstMember : index,
      fc.boolean(),
    )
    .map(
      ([c, x, n, member, lost]) =>
        new HandshakeCmd(kind, c, x, n, member, lost),
    );
}

// Most doubles lie close to zero, so some people are put far off: outside the
// covered area, or west, which draws the middle by distance there.
const position: fc.Arbitrary<Cmd> = fc
  .tuple(
    index,
    fc.oneof(
      { weight: 9, arbitrary: lat },
      { weight: 1, arbitrary: fc.constant(85) },
    ),
    fc.oneof(
      { weight: 4, arbitrary: lng },
      { weight: 1, arbitrary: fc.constant(-120) },
    ),
    accuracyM,
  )
  .map(
    ([c, la, ln, acc]) =>
      new MessageCmd(
        c,
        () => ({ t: "position", lat: la, lng: ln, accuracyM: acc }),
        "position",
      ),
  );
const modeChange: fc.Arbitrary<Cmd> = fc
  .tuple(index, fc.constantFrom(...TRAVEL_MODES))
  .map(([c, mode]) => new MessageCmd(c, () => ({ t: "mode", mode }), "mode"));
const accept: fc.Arbitrary<Cmd> = index.map(
  (c) =>
    new MessageCmd(
      c,
      (m) => ({ t: "accept", proposalId: m.proposal?.id ?? "p0" }),
      "accept",
    ),
);
const unlock: fc.Arbitrary<Cmd> = index.map(
  (c) => new MessageCmd(c, () => ({ t: "unlock" }), "unlock"),
);
const leave: fc.Arbitrary<Cmd> = index.map(
  (c) => new MessageCmd(c, () => ({ t: "leave" }), "leave"),
);
/** What "Meet here" sends: the point on the screen. */
const proposeThePoint: fc.Arbitrary<Cmd> = index.map(
  (c) =>
    new MessageCmd(
      c,
      (m) =>
        m.meeting === null || m.meeting === "none"
          ? { t: "propose", lat: 32, lng: 34 }
          : { t: "propose", lat: m.meeting.lat, lng: m.meeting.lng },
      "propose the current point",
    ),
);
/** What the same button sends once a place is picked. */
const proposeAPlace: fc.Arbitrary<Cmd> = index.map(
  (c) =>
    new MessageCmd(
      c,
      (m) =>
        m.listed === null
          ? { t: "propose", lat: 32, lng: 34, placeId: "osm:n0" }
          : {
              t: "propose",
              lat: m.listed.place.lat,
              lng: m.listed.place.lng,
              placeId: m.listed.place.id,
            },
      "propose a listed place",
    ),
);
const answerCmds: fc.Arbitrary<Cmd>[] = (
  ["found", "found", "none", "failed", "failed"] as const
).map((outcome) =>
  fc.tuple(lat, lng).map(([la, ln]) => new AnswerCmd(outcome, la, ln)),
);

/** What happens around the meeting point, for a session that starts with two people placed. */
const meetingCommands: fc.Arbitrary<Cmd>[] = [
  fc.constant(new AskCmd()),
  fc.constant(new AskCmd()),
  fc.constant(new AskCmd()),
  ...answerCmds,
  position,
  modeChange,
  index.map(
    (c) => new MessageCmd(c, () => ({ t: "stopSharing" }), "stopSharing"),
  ),
  proposeThePoint,
  proposeThePoint,
  fc.constant(new AskPlacesCmd()),
  fc.constant(new AskPlacesCmd()),
  ...(["found", "found", "empty", "failed"] as const).map((outcome) =>
    fc.constant(new PlacesCmd(outcome)),
  ),
  proposeAPlace,
  proposeAPlace,
  accept,
  index.map(
    (c) =>
      new MessageCmd(
        c,
        (m) => ({ t: "withdraw", proposalId: m.proposal?.id ?? "p0" }),
        "withdraw",
      ),
  ),
  unlock,
  unlock,
  leave,
  index.map((c) => new EndCmd(c)),
  index.map((c) => new OpenCmd(c)),
  handshake("join"),
  handshake("resume"),
  index.map((c) => new DuplicateCmd(c)),
  index.map((c) => new CloseCmd(c)),
  fc.integer({ min: 1, max: 60 * 1000 }).map((ms) => new TickCmd(ms)),
  fc.constant(new EvictCmd()),
  fc.constant(new CrashCmd()),
];

// Opening and joining are listed more than once so that runs spend most of
// their length with people in the session.
const commands: fc.Arbitrary<Cmd>[] = [
  index.map((c) => new OpenCmd(c)),
  index.map((c) => new OpenCmd(c)),
  index.map((c) => new OpenCmd(c)),
  handshake("join"),
  handshake("join"),
  handshake("join"),
  handshake("resume"),
  handshake("resume"),
  handshake("rejoin"),
  handshake("rejoin"),
  handshake("rejoin"),
  position,
  index.map(
    (c) => new MessageCmd(c, () => ({ t: "stopSharing" }), "stopSharing"),
  ),
  modeChange,
  ...[0, 1].map(() =>
    fc.tuple(index, lat, lng).map(
      ([c, la, ln]) =>
        new MessageCmd(
          c,
          () => ({
            t: "propose",
            lat: la,
            lng: ln,
          }),
          "propose",
        ),
    ),
  ),
  ...[false, false, true].map((stale) =>
    index.map(
      (c) =>
        new MessageCmd(
          c,
          (m) => ({
            t: "accept",
            proposalId: stale ? "p0" : (m.proposal?.id ?? "p0"),
          }),
          stale ? "accept a replaced proposal" : "accept",
        ),
    ),
  ),
  unlock,
  leave,
  index.map((c) => new DuplicateCmd(c)),
  fc
    .tuple(
      index,
      fc.oneof(
        fc.string().map((text) => `not json ${text}`),
        fc.json().map((json) => `{"t":"nope","x":${json}}`),
        fc.constant(`{"t":"leave","pad":"${"x".repeat(3000)}"}`),
        fc.constant('{"t":"position","lat":91,"lng":0,"accuracyM":1}'),
        fc.constant(null),
      ),
    )
    .map(([c, data]) => new GarbageCmd(c, data)),
  index.map((c) => new CloseCmd(c)),
  index.map((c) => new AbandonCmd(c)),
  fc.integer({ min: 1, max: 2 * 60 * 60 * 1000 }).map((ms) => new TickCmd(ms)),
  fc.constant(new EvictCmd()),
  fc.constant(new CrashCmd()),
];

function setup(): { model: Model; real: Real } {
  return {
    model: {
      members: new Map(),
      nextMemberNo: 1,
      conns: new Map(),
      abandoned: new Set(),
      lastMessage: new Map(),
      nextConn: 1,
      meeting: null,
      inFlight: null,
      listed: null,
      placesInFlight: null,
      proposal: null,
      destination: null,
      seq: 0,
      elapsed: 0,
    },
    real: { sim: new Sim("ABCDEF", KEEP_OUT, NO_PEOPLE) },
  };
}

/** Two people, and almost every connection the session may hold is open. */
function setupCrowded(): { model: Model; real: Real } {
  const { model, real } = setupTwoPeople();
  while (model.conns.size < LIMITS.connections - 1) {
    const conn = `c${model.nextConn++}`;
    real.sim.open(conn);
    model.conns.set(conn, null);
  }
  assertAgrees(model, real);
  return { model, real };
}

/** Dana and Noa have joined and are placed. */
function setupTwoPeople(): { model: Model; real: Real } {
  const { model, real } = setup();
  for (const ctxNo of [0, 1]) {
    const conn = `c${model.nextConn++}`;
    real.sim.open(conn);
    model.conns.set(conn, null);
    const name = NAMES[ctxNo] ?? "";
    deliver(model, real, conn, { t: "join", token: token(ctxNo), name });
    deliver(model, real, conn, {
      t: "position",
      lat: 32 + ctxNo,
      lng: 34.8,
      accuracyM: 10,
    });
  }
  assertAgrees(model, real);
  return { model, real };
}

/** Their point is on the screens, by travel time, with a place beside it. */
function setupWithAPlace(): { model: Model; real: Real } {
  const { model, real } = setupTwoPeople();
  new AskCmd().run(model);
  new AnswerCmd("found", 32.5, 34.9).run(model, real);
  new AskPlacesCmd().run(model);
  new PlacesCmd("found").run(model, real);
  return { model, real };
}

/** Long enough for a slow runner. A set takes two to three seconds. */
const TIMEOUT_MS = 30_000;

it.each([
  ["from an empty session", setup, commands, 500],
  ["with two people and a meeting point", setupTwoPeople, meetingCommands, 500],
  // From the start above, half the world is out of bounds, and a list is rare.
  ["with a place beside the point", setupWithAPlace, meetingCommands, 200],
  ["with almost no room for another connection", setupCrowded, commands, 200],
] as const)(
  "agrees with the model for every order of inputs, %s",
  async (_name, start, inputs, numRuns) => {
    // Compatibility: fast-check 5 reports a failed property by rejecting the
    // promise `assert` returns. Not awaited, a failure is not this test's.
    await fc.assert(
      // Compatibility: fast-check 4 and later keep sequences short unless the
      // size is given, even with maxCommands set.
      fc.property(
        fc.commands([...inputs], { maxCommands: 60, size: "max" }),
        (cmds) => {
          fc.modelRun(start, cmds);
        },
      ),
      { seed: 42, numRuns },
    );
  },
  TIMEOUT_MS,
);

it("reached every situation those runs are for", () => {
  console.info("model test reached", reached);
  for (const [situation, times] of Object.entries(reached)) {
    expect(times, `the runs never reached: ${situation}`).toBeGreaterThan(0);
  }
});

it("a context that never joined can take up a member and remove them, as the design says", () => {
  const sim = new Sim();
  const dana = sim.join("a", 1, "Dana");
  sim.join("b", 2, "Noa");
  sim.open("stranger");
  sim.send("stranger", { t: "rejoin", token: token(5), memberId: dana });
  expect(sim.lastSnapshot("b")?.members[0]).toMatchObject({
    id: dana,
    rejoinCount: 1,
  });
  sim.send("stranger", { t: "leave" });
  expect(sim.lastSnapshot("b")?.members.map((member) => member.name)).toEqual([
    "Noa",
  ]);
  expect(sim.last("a")).toEqual({ t: "left" });
  // The real Dana is told, and one message brings her back under her name.
  sim.open("a2");
  sim.send("a2", { t: "resume", token: token(1) });
  expect(sim.last("a2")).toEqual({ t: "error", code: "unknown-token" });
  sim.send("a2", { t: "join", token: token(1), name: "Dana" });
  expect(sim.last("a2")).toMatchObject({ t: "welcome", memberId: "m3" });
});
