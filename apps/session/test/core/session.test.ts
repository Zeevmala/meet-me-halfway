import { describe, expect, it } from "vitest";
import { memberForToken, restore, snapshotOf } from "../../src/core/session";
import { CLOSE, LIMITS } from "../../src/core/types";
import { KEY, Sim, T0, token } from "./sim";

const TEL_AVIV = { lat: 32.0853, lng: 34.7818, accuracyM: 12 };
const HAIFA = { lat: 32.794, lng: 34.9896, accuracyM: 20 };

function twoPeople(): { sim: Sim; dana: string; noa: string } {
  const sim = new Sim();
  const dana = sim.join("a", 1, "Dana");
  const noa = sim.join("b", 2, "Noa");
  sim.send("a", { t: "position", ...TEL_AVIV });
  sim.send("b", { t: "position", ...HAIFA });
  return { sim, dana, noa };
}

describe("creating a session", () => {
  it("starts empty and ends 24 hours later", () => {
    const sim = new Sim();
    expect(sim.runtime.state).toMatchObject({
      v: 1,
      code: "ABCDEF",
      createdAt: T0,
      expiresAt: T0 + LIMITS.lifetimeMs,
      seq: 0,
      members: [],
    });
    expect(sim.persisted).toEqual(sim.runtime.state);
  });

  it("refuses to create over a session that exists", () => {
    const sim = new Sim();
    sim.join("a", 1, "Dana");
    const out = sim.apply({ kind: "create", code: "ABCDEF", key: KEY });
    expect(out.created).toBe(false);
    expect(sim.runtime.state?.members).toHaveLength(1);
  });

  it("answers a connection to no session with an error and a close", () => {
    const sim = new Sim(null);
    sim.open("a");
    expect(sim.last("a")).toEqual({ t: "error", code: "session-not-found" });
    expect(sim.closed.get("a")?.code).toBe(CLOSE.notFound);
  });
});

describe("opening a connection", () => {
  it("says hello with names only", () => {
    const { sim, dana, noa } = twoPeople();
    sim.open("c");
    expect(sim.last("c")).toEqual({
      t: "hello",
      v: 1,
      roster: [
        { id: dana, name: "Dana" },
        { id: noa, name: "Noa" },
      ],
      full: false,
    });
  });

  it("sends an unbound connection no snapshot", () => {
    const { sim } = twoPeople();
    sim.open("c");
    sim.send("a", { t: "mode", mode: "walking" });
    expect(sim.lastSnapshot("c")).toBeUndefined();
  });

  it("makes room for a seventeenth connection by closing the quietest, and loses nobody", () => {
    const { sim, noa } = twoPeople();
    for (let i = 2; i < LIMITS.connections; i++) sim.open(`c${i}`);
    sim.open("extra", "b");
    expect(sim.last("extra")).toMatchObject({ t: "hello" });
    expect(sim.closed.get("b")?.code).toBe(CLOSE.crowdedOut);
    expect(sim.runtime.bindings.size).toBe(LIMITS.connections);
    expect(sim.lastSnapshot("a")?.members[1]).toMatchObject({
      id: noa,
      connected: false,
    });
    sim.send("extra", { t: "resume", token: token(2) });
    expect(sim.last("extra")).toMatchObject({ t: "welcome", memberId: noa });
  });

  it("closes the oldest connection when it isn't told which is quietest", () => {
    const sim = new Sim();
    for (let i = 0; i < LIMITS.connections; i++) sim.open(`c${i}`);
    sim.open("extra");
    expect(sim.closed.get("c0")?.code).toBe(CLOSE.crowdedOut);
    expect(sim.last("extra")).toMatchObject({ t: "hello" });
  });
});

describe("joining", () => {
  it("welcomes a new member with the whole snapshot", () => {
    const sim = new Sim();
    sim.open("a");
    sim.send("a", { t: "join", token: token(1), name: "  Dana   Levi " });
    const reply = sim.last("a");
    expect(reply).toMatchObject({
      t: "welcome",
      memberId: "m1",
      serverBehind: false,
      snapshot: {
        seq: 1,
        now: T0,
        members: [
          {
            id: "m1",
            name: "Dana Levi",
            mode: "driving",
            connected: true,
            position: null,
            rejoinedAt: null,
            rejoinCount: 0,
          },
        ],
      },
    });
    expect(JSON.stringify(reply)).not.toContain(token(1));
  });

  it("refuses a sixth member", () => {
    const sim = new Sim();
    ["Dana", "Noa", "Avi", "Lior", "Maya"].forEach((name, i) =>
      sim.join(`c${i}`, i, name),
    );
    sim.open("x");
    expect(sim.last("x")).toMatchObject({ t: "hello", full: true });
    sim.send("x", { t: "join", token: token(9), name: "Tal" });
    expect(sim.last("x")).toEqual({ t: "error", code: "session-full" });
    expect(sim.runtime.state?.members).toHaveLength(5);
  });

  it("refuses a name a member already has, however it is typed", () => {
    const sim = new Sim();
    sim.join("a", 1, "Dana");
    sim.open("b");
    sim.send("b", { t: "join", token: token(2), name: " dANA " });
    expect(sim.last("b")).toEqual({ t: "error", code: "name-taken" });
  });

  it("welcomes a repeated join as the member it already made", () => {
    const sim = new Sim();
    sim.open("a");
    sim.send("a", { t: "join", token: token(1), name: "Dana" });
    sim.close("a");
    sim.open("b");
    sim.send("b", { t: "join", token: token(1), name: "Dana" });
    expect(sim.last("b")).toMatchObject({ t: "welcome", memberId: "m1" });
    expect(sim.runtime.state?.members).toHaveLength(1);
  });

  it("refuses everything but a handshake on an unbound connection", () => {
    const sim = new Sim();
    sim.open("a");
    sim.send("a", { t: "position", ...TEL_AVIV });
    expect(sim.last("a")).toEqual({ t: "error", code: "not-joined" });
    sim.send("a", { t: "leave" });
    expect(sim.last("a")).toEqual({ t: "error", code: "not-joined" });
  });
});

describe("a dropped connection", () => {
  it("changes only whether the member is connected", () => {
    const { sim, noa } = twoPeople();
    sim.close("b");
    const seen = sim.lastSnapshot("a");
    expect(seen?.members).toHaveLength(2);
    expect(seen?.members[1]).toMatchObject({
      id: noa,
      name: "Noa",
      connected: false,
      position: { ...HAIFA },
    });
  });

  it("removes nobody however long the silence lasts", () => {
    const { sim } = twoPeople();
    sim.close("a");
    sim.close("b");
    sim.now += LIMITS.lifetimeMs - 60_000;
    sim.open("c");
    expect(sim.last("c")).toMatchObject({
      t: "hello",
      roster: [{ name: "Dana" }, { name: "Noa" }],
    });
  });

  it("keeps a member connected while another of their connections is open", () => {
    const { sim, noa } = twoPeople();
    sim.open("b2");
    sim.send("b2", { t: "resume", token: token(2) });
    const before = sim.runtime.state?.seq;
    sim.close("b");
    expect(sim.runtime.state?.seq).toBe(before);
    expect(snapshotOf(sim.runtime, sim.now)?.members[1]).toMatchObject({
      id: noa,
      connected: true,
    });
  });
});

describe("resuming", () => {
  it("is one message answered by a full snapshot, as the same member", () => {
    const { sim, noa } = twoPeople();
    sim.close("b");
    sim.now += 180_000;
    sim.open("b2");
    sim.send("b2", { t: "resume", token: token(2), lastSeq: 4 });
    const reply = sim.last("b2");
    expect(reply).toMatchObject({
      t: "welcome",
      memberId: noa,
      serverBehind: false,
    });
    const snapshot = sim.lastSnapshot("b2");
    expect(snapshot?.now).toBe(T0 + 180_000);
    expect(snapshot?.members[1]).toMatchObject({
      connected: true,
      position: { ...HAIFA, at: T0 },
    });
    expect(sim.lastSnapshot("a")).toEqual(snapshot);
  });

  it("works while the old connection is still thought open", () => {
    const { sim, noa } = twoPeople();
    sim.open("b2");
    sim.send("b2", { t: "resume", token: token(2) });
    expect(sim.last("b2")).toMatchObject({ t: "welcome", memberId: noa });
    expect(sim.runtime.state?.members).toHaveLength(2);
  });

  it("moves a bound connection to the member whose token it sends", () => {
    const { sim, dana, noa } = twoPeople();
    sim.send("a", { t: "resume", token: token(2) });
    expect(sim.last("a")).toMatchObject({ t: "welcome", memberId: noa });
    expect(sim.runtime.bindings.get("a")).toBe(noa);
    expect(sim.lastSnapshot("b")?.members).toMatchObject([
      { id: dana, connected: false },
      { id: noa, connected: true },
    ]);
  });

  it("refuses a token that speaks for nobody", () => {
    const { sim } = twoPeople();
    sim.open("c");
    sim.send("c", { t: "resume", token: token(7) });
    expect(sim.last("c")).toEqual({ t: "error", code: "unknown-token" });
    expect(sim.runtime.bindings.get("c")).toBeNull();
  });

  it("says so when the client has seen a later seq than the object has", () => {
    const { sim } = twoPeople();
    sim.open("c");
    sim.send("c", { t: "resume", token: token(1), lastSeq: 999 });
    expect(sim.last("c")).toMatchObject({ t: "welcome", serverBehind: true });
  });
});

describe("rejoining from a new browser context", () => {
  it("takes up the member, keeps the old token working and shows it to everyone", () => {
    const { sim, noa } = twoPeople();
    sim.now += 5_000;
    sim.open("safari");
    sim.send("safari", { t: "rejoin", token: token(3), memberId: noa });
    expect(sim.last("safari")).toMatchObject({ t: "welcome", memberId: noa });
    expect(sim.lastSnapshot("a")?.members[1]).toMatchObject({
      id: noa,
      rejoinedAt: T0 + 5_000,
      rejoinCount: 1,
      position: { ...HAIFA },
    });
    expect(sim.runtime.state?.members).toHaveLength(2);
    const state = sim.runtime.state;
    expect(state && memberForToken(state, token(2))?.id).toBe(noa);
    expect(state && memberForToken(state, token(3))?.id).toBe(noa);
  });

  it("is the same rejoin when sent again", () => {
    const { sim, noa } = twoPeople();
    sim.open("c");
    sim.send("c", { t: "rejoin", token: token(3), memberId: noa });
    sim.close("c");
    sim.open("d");
    sim.send("d", { t: "rejoin", token: token(3), memberId: noa });
    expect(sim.last("d")).toMatchObject({ t: "welcome", memberId: noa });
    expect(sim.runtime.state?.members[1]?.rejoinCount).toBe(1);
  });

  it("never drops the token the member joined with", () => {
    const { sim, noa } = twoPeople();
    for (let ctx = 10; ctx < 16; ctx++) {
      sim.open(`r${ctx}`);
      sim.send(`r${ctx}`, { t: "rejoin", token: token(ctx), memberId: noa });
      sim.close(`r${ctx}`);
    }
    const state = sim.runtime.state;
    expect(state?.members[1]?.tokens).toEqual([
      token(2),
      token(13),
      token(14),
      token(15),
    ]);
    expect(state && memberForToken(state, token(10))).toBeNull();
  });

  it("refuses a member that does not exist", () => {
    const { sim } = twoPeople();
    sim.open("c");
    sim.send("c", { t: "rejoin", token: token(3), memberId: "m9" });
    expect(sim.last("c")).toEqual({ t: "error", code: "unknown-member" });
  });
});

describe("positions and modes", () => {
  it("stamps a position with the object's clock", () => {
    const sim = new Sim();
    sim.join("a", 1, "Dana");
    sim.now += 42;
    sim.send("a", { t: "position", ...TEL_AVIV });
    expect(sim.lastSnapshot("a")?.members[0]?.position).toEqual({
      ...TEL_AVIV,
      at: T0 + 42,
    });
  });

  it("clears a position on stopSharing and keeps the member", () => {
    const { sim, dana } = twoPeople();
    sim.send("a", { t: "stopSharing" });
    expect(sim.lastSnapshot("b")?.members[0]).toMatchObject({
      id: dana,
      connected: true,
      position: null,
    });
  });

  it("stores a mode per person", () => {
    const { sim } = twoPeople();
    sim.send("b", { t: "mode", mode: "cycling" });
    expect(sim.lastSnapshot("a")?.members.map((m) => m.mode)).toEqual([
      "driving",
      "cycling",
    ]);
  });

  it("sends nothing when a mode does not change", () => {
    const { sim } = twoPeople();
    const before = sim.runtime.state?.seq;
    const out = sim.send("b", { t: "mode", mode: "driving" });
    expect(out.send).toEqual([]);
    expect(sim.runtime.state?.seq).toBe(before);
  });
});

describe("the destination", () => {
  const CAFE = { lat: 32.43, lng: 34.92 };

  it("locks when another member accepts the proposal", () => {
    const { sim, dana, noa } = twoPeople();
    sim.send("a", { t: "propose", ...CAFE });
    const proposal = sim.lastSnapshot("b")?.proposal;
    expect(proposal).toMatchObject({ ...CAFE, by: dana });
    sim.send("b", { t: "accept", proposalId: proposal?.id ?? "" });
    const snapshot = sim.lastSnapshot("a");
    expect(snapshot?.proposal).toBeNull();
    expect(snapshot?.destination).toMatchObject({
      ...CAFE,
      proposedBy: dana,
      acceptedBy: noa,
    });
  });

  it("does not let the proposer accept, unless they are alone", () => {
    const { sim } = twoPeople();
    sim.send("a", { t: "propose", ...CAFE });
    const id = sim.lastSnapshot("a")?.proposal?.id ?? "";
    sim.send("a", { t: "accept", proposalId: id });
    expect(sim.last("a")).toEqual({ t: "error", code: "own-proposal" });

    const alone = new Sim();
    alone.join("a", 1, "Dana");
    alone.send("a", { t: "propose", ...CAFE });
    alone.send("a", {
      t: "accept",
      proposalId: alone.lastSnapshot("a")?.proposal?.id ?? "",
    });
    expect(alone.lastSnapshot("a")?.destination).toMatchObject(CAFE);
  });

  it("refuses an accept for a proposal that has been replaced", () => {
    const { sim } = twoPeople();
    sim.send("a", { t: "propose", ...CAFE });
    const first = sim.lastSnapshot("b")?.proposal?.id ?? "";
    sim.send("a", { t: "propose", lat: 32.1, lng: 34.8 });
    sim.send("b", { t: "accept", proposalId: first });
    expect(sim.last("b")).toEqual({ t: "error", code: "stale-proposal" });
    expect(sim.runtime.state?.destination).toBeNull();
  });

  it("holds through a drop and a leave, and no suggestion is taken until it is unlocked", () => {
    const { sim } = twoPeople();
    sim.send("a", { t: "propose", ...CAFE });
    sim.send("b", {
      t: "accept",
      proposalId: sim.lastSnapshot("b")?.proposal?.id ?? "",
    });
    sim.send("b", { t: "propose", lat: 32.1, lng: 34.8 });
    expect(sim.last("b")).toEqual({ t: "error", code: "stale-proposal" });
    expect(sim.runtime.state?.proposal).toBeNull();
    sim.close("b");
    sim.send("a", { t: "leave" });
    expect(sim.runtime.state?.destination).toMatchObject(CAFE);
    sim.join("c", 3, "Avi");
    sim.send("c", { t: "unlock" });
    expect(sim.runtime.state?.destination).toBeNull();
    sim.send("c", { t: "propose", lat: 32.1, lng: 34.8 });
    expect(sim.runtime.state?.proposal).not.toBeNull();
  });
});

describe("leaving", () => {
  it("removes the member, their tokens and position, and closes their connections", () => {
    const { sim, noa } = twoPeople();
    sim.open("a2");
    sim.send("a2", { t: "resume", token: token(1) });
    sim.send("a", { t: "leave" });
    for (const conn of ["a", "a2"]) {
      expect(sim.last(conn)).toEqual({ t: "left" });
      expect(sim.closed.get(conn)?.code).toBe(CLOSE.left);
      expect(sim.runtime.bindings.has(conn)).toBe(false);
    }
    expect(sim.lastSnapshot("b")?.members.map((m) => m.id)).toEqual([noa]);
    expect(JSON.stringify(sim.persisted)).not.toContain(token(1));
    sim.open("c");
    sim.send("c", { t: "resume", token: token(1) });
    expect(sim.last("c")).toEqual({ t: "error", code: "unknown-token" });
  });

  it("frees the seat and never reuses the member id", () => {
    const { sim } = twoPeople();
    sim.send("a", { t: "leave" });
    expect(sim.join("c", 3, "Dana")).toBe("m3");
  });
});

describe("expiry", () => {
  it("tells everyone, closes every connection and deletes everything", () => {
    const { sim } = twoPeople();
    sim.open("c");
    const out = sim.expire();
    expect(out.wipe).toBe(true);
    for (const conn of ["a", "b", "c"]) {
      expect(sim.last(conn)).toEqual({ t: "expired" });
      expect(sim.closed.get(conn)?.code).toBe(CLOSE.expired);
    }
    expect(sim.runtime.state).toBeNull();
    expect(sim.persisted).toBeNull();
    expect(sim.runtime.bindings.size).toBe(0);
  });

  it("treats any input after the expiry time as expiry", () => {
    const { sim } = twoPeople();
    sim.now = T0 + LIMITS.lifetimeMs;
    const out = sim.send("a", { t: "position", ...TEL_AVIV });
    expect(out.wipe).toBe(true);
    expect(sim.runtime.state).toBeNull();
  });
});

describe("eviction and crash", () => {
  it("keeps everything and every binding through an eviction", () => {
    const { sim } = twoPeople();
    const before = sim.runtime;
    sim.evict();
    expect(sim.runtime).toEqual(before);
    sim.send("b", { t: "mode", mode: "walking" });
    expect(sim.lastSnapshot("a")?.members[1]?.mode).toBe("walking");
  });

  it("keeps every member, position and the destination through a crash", () => {
    const { sim, dana, noa } = twoPeople();
    sim.send("a", { t: "propose", lat: 32.4, lng: 34.9 });
    sim.send("b", {
      t: "accept",
      proposalId: sim.lastSnapshot("b")?.proposal?.id ?? "",
    });
    const seqBefore = sim.runtime.state?.seq ?? 0;
    sim.crash();
    expect(sim.runtime.bindings.size).toBe(0);
    sim.open("a2");
    sim.send("a2", { t: "resume", token: token(1), lastSeq: seqBefore });
    const reply = sim.last("a2");
    expect(reply).toMatchObject({ t: "welcome", memberId: dana });
    const snapshot = sim.lastSnapshot("a2");
    expect(snapshot?.seq).toBe(seqBefore + 1);
    expect(snapshot?.members).toMatchObject([
      { id: dana, connected: true, position: { ...TEL_AVIV } },
      { id: noa, connected: false, position: { ...HAIFA } },
    ]);
    expect(snapshot?.destination).toMatchObject({ lat: 32.4, lng: 34.9 });
  });

  it("drops a binding to a member that no longer exists", () => {
    const { sim } = twoPeople();
    const rebuilt = restore(
      sim.persisted,
      [{ conn: "ghost", memberId: "m9" }],
      { polygons: [] },
    );
    expect(rebuilt.bindings.get("ghost")).toBeNull();
  });
});

describe("bad input", () => {
  it("answers with an error and changes nothing", () => {
    const { sim } = twoPeople();
    const before = sim.runtime;
    for (const data of [
      "not json",
      "[]",
      '{"t":"fly"}',
      '{"t":"position","lat":91,"lng":0,"accuracyM":1}',
      '{"t":"position","lat":0,"lng":181,"accuracyM":1}',
      '{"t":"position","lat":"32","lng":34,"accuracyM":1}',
      '{"t":"mode","mode":"flying"}',
      null,
    ]) {
      sim.raw("a", data);
      expect(sim.last("a")).toEqual({ t: "error", code: "bad-message" });
    }
    sim.raw("a", JSON.stringify({ t: "leave", pad: "x".repeat(3000) }));
    expect(sim.last("a")).toEqual({ t: "error", code: "too-large" });
    expect(sim.runtime).toEqual(before);
  });

  it("ignores a message from a connection it does not know", () => {
    const { sim } = twoPeople();
    const before = sim.runtime;
    const out = sim.send("nobody", { t: "leave" });
    expect(out.send).toEqual([]);
    expect(sim.runtime).toEqual(before);
  });
});
