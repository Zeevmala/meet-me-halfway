import { beforeEach, describe, expect, it } from "vitest";
import { Link, type LinkState, type Saved } from "../src/session/link";
import { FakeServer, ManualClock } from "./server";

const TEL_AVIV = { lat: 32.0853, lng: 34.7818, accuracyM: 12 };
const HAIFA = { lat: 32.794, lng: 34.9896, accuracyM: 20 };

let clock: ManualClock;
let server: FakeServer;

beforeEach(() => {
  clock = new ManualClock();
  server = new FakeServer(clock);
});

function open(saved: { value: Saved | null } = { value: null }) {
  const link = new Link(server.phone(saved));
  link.start();
  clock.advance(0);
  return { link, saved };
}

function dana() {
  const phone = open();
  phone.link.join("Dana", "driving");
  return phone;
}

function names(state: LinkState): string[] {
  return state.snapshot?.members.map(({ name }) => name) ?? [];
}

const lastConn = () => `c${server.connects}`;

describe("coming in", () => {
  it("shows who is there before asking for a name", () => {
    dana();
    const { link } = open();
    expect(link.state).toMatchObject({
      phase: "choosing",
      online: true,
      roster: [{ id: "m1", name: "Dana" }],
      full: false,
    });
  });

  it("joins, and both see each other", () => {
    const first = dana().link;
    const second = open().link;
    second.join("Noa", "cycling");
    expect(second.state).toMatchObject({ phase: "in", memberId: "m2" });
    expect(names(first.state)).toEqual(["Dana", "Noa"]);
    expect(second.state.snapshot).toEqual(first.state.snapshot);
  });

  it("goes back to the choice when the name is taken", () => {
    dana();
    const { link } = open();
    link.join("dana", "driving");
    expect(link.state).toMatchObject({
      phase: "choosing",
      refusal: "name-taken",
    });
  });

  it("takes up a member who is already in, from a new browser", () => {
    dana();
    const { link } = open();
    link.rejoin("m1");
    expect(link.state).toMatchObject({ phase: "in", memberId: "m1" });
    expect(server.names).toEqual(["Dana"]);
  });
});

describe("a session it can't talk to", () => {
  const named = { name: "x".repeat(200), mode: "driving" } as const;
  it.each<Saved>([
    { token: "not a token", pending: null },
    {
      token: "A".repeat(43),
      pending: { t: "join", token: "A".repeat(43), ...named },
    },
  ])("asks for the name again when it can't read who this is", (value) => {
    const saved: { value: Saved | null } = { value };
    const { link } = open(saved);
    expect(link.state).toMatchObject({
      phase: "choosing",
      online: true,
      refusal: "bad-message",
    });
    expect(saved.value).toBeNull();
    link.join("Dana", "driving");
    expect(link.state).toMatchObject({ phase: "in", refusal: null });
  });

  it("keeps who it is when a message of someone who is in can't be read", () => {
    const phone = dana();
    phone.link.send({ t: "accept", proposalId: "" });
    expect(phone.link.state).toMatchObject({ phase: "in", online: true });
    expect(phone.saved.value).not.toBeNull();
  });

  it.each(["not json", "null", "7", "{}"])(
    "tries a new connection when it is sent %s",
    (text) => {
      const { link } = dana();
      server.sockets.get(lastConn())?.events.onMessage(text);
      expect(link.state).toMatchObject({ phase: "in", online: false });
      clock.advance(1000);
      expect(link.state).toMatchObject({ phase: "in", online: true });
      expect(server.names).toEqual(["Dana"]);
    },
  );
});

describe("staying in", () => {
  it("comes back by itself after a drop, and keeps showing what it knew", () => {
    const { link } = dana();
    link.position(TEL_AVIV);
    server.cut(lastConn());
    expect(link.state).toMatchObject({ phase: "in", online: false });
    expect(names(link.state)).toEqual(["Dana"]);
    clock.advance(1000);
    expect(link.state).toMatchObject({ phase: "in", online: true });
    expect(server.names).toEqual(["Dana"]);
  });

  it("waits longer after each failure, and never longer than eight seconds or so", () => {
    dana();
    server.unreachable = true;
    server.cutAll();
    const attempts: number[] = [];
    let before = server.connects;
    for (let ms = 0; ms < 60_000; ms += 100) {
      clock.advance(100);
      if (server.connects > before) attempts.push(clock.now);
      before = server.connects;
    }
    const gaps = attempts.slice(1).map((at, i) => at - (attempts[i] ?? 0));
    expect(gaps[0]).toBeLessThan(gaps[3] ?? 0);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(10_000);
    expect(attempts.length).toBeGreaterThan(6);
  });

  it("tries at once when the page is seen again", () => {
    const { link } = dana();
    server.unreachable = true;
    server.cutAll();
    clock.advance(60_000);
    server.unreachable = false;
    link.wake();
    clock.advance(0);
    expect(link.state.online).toBe(true);
  });

  it("is back within seconds of the page being seen again over a dead socket", () => {
    const { link } = dana();
    const socket = server.sockets.get(lastConn());
    if (socket === undefined) throw new Error("no socket");
    // Hours in Waze: the network changed and nothing ran here meanwhile.
    socket.dead = true;
    link.wake();
    link.wake();
    clock.advance(3000);
    expect(link.state).toMatchObject({ phase: "in", online: true });
    expect(server.connects).toBe(2);
    expect(server.names).toEqual(["Dana"]);
  });

  it("loses nothing that is said to a dead socket in the seconds before it is replaced", () => {
    const { link } = dana();
    link.position(TEL_AVIV);
    const socket = server.sockets.get(lastConn());
    if (socket === undefined) throw new Error("no socket");
    socket.dead = true;
    link.wake();
    clock.advance(1000);
    link.position(HAIFA);
    link.send({ t: "mode", mode: "walking" });
    clock.advance(4000);
    expect(server.runtime.state?.members[0]).toMatchObject({
      mode: "walking",
      position: HAIFA,
    });
  });

  it("doesn't bring back a tap from before a long time out of touch", () => {
    const { link } = dana();
    const socket = server.sockets.get(lastConn());
    if (socket === undefined) throw new Error("no socket");
    socket.dead = true;
    server.unreachable = true;
    link.wake();
    link.send({ t: "leave" });
    clock.advance(60_000);
    server.unreachable = false;
    clock.advance(20_000);
    expect(link.state).toMatchObject({ phase: "in", online: true });
    expect(server.names).toEqual(["Dana"]);
  });

  /** Time passes for a page that is asleep: no timer of its own runs. */
  const sleep = (ms: number) => (clock.now += ms);

  it("doesn't bring back a tap or a place from before a long sleep", () => {
    const { link } = dana();
    link.position(TEL_AVIV);
    const before = server.runtime.state?.members[0]?.position;
    const socket = server.sockets.get(lastConn());
    if (socket === undefined) throw new Error("no socket");
    socket.dead = true;
    link.position(HAIFA);
    link.send({ t: "end" });
    sleep(60 * 60 * 1000);
    link.wake();
    clock.advance(4000);
    expect(link.state).toMatchObject({ phase: "in", online: true });
    expect(server.connects).toBe(2);
    expect(server.runtime.state?.members[0]?.position).toEqual(before);
  });

  it("isn't fooled by what a dead socket had left to say", () => {
    const { link } = dana();
    const socket = server.sockets.get(lastConn());
    if (socket === undefined) throw new Error("no socket");
    socket.dead = true;
    sleep(60_000);
    link.wake();
    const { snapshot } = link.state;
    socket.events.onMessage(JSON.stringify({ t: "snapshot", ...snapshot }));
    link.send({ t: "leave" });
    clock.advance(4000);
    expect(server.connects).toBe(2);
    expect(link.state.phase).toBe("left");
    expect(server.names).toEqual([]);
  });

  it("comes back when it was closed for saying nothing, and is still the same person", () => {
    const { link, saved } = dana();
    server.cut(lastConn());
    expect(saved.value).not.toBeNull();
    clock.advance(1000);
    expect(link.state).toMatchObject({ phase: "in", online: true });
  });

  it("doesn't wait out a connection that hung while the page was away", () => {
    server.silent = true;
    const { link } = open();
    server.silent = false;
    link.wake();
    clock.advance(3000);
    expect(link.state.phase).toBe("choosing");
  });

  it("pings by the clock, however much the session has to say", () => {
    const { link } = dana();
    const friend = open().link;
    friend.join("Noa", "driving");
    for (let second = 0; second < 60; second += 5) {
      friend.position({ ...HAIFA, accuracyM: second });
      clock.advance(5000);
    }
    expect(link.state.online).toBe(true);
    expect(
      server.received.filter((text) => text === "ping").length,
    ).toBeGreaterThanOrEqual(4);
  });

  it("keeps a live socket when the page is seen again", () => {
    const { link } = dana();
    link.wake();
    clock.advance(10_000);
    expect(link.state.online).toBe(true);
    expect(server.connects).toBe(1);
  });

  it("shows that it is out of touch while a dead socket is replaced", () => {
    const { link } = dana();
    const socket = server.sockets.get(lastConn());
    if (socket === undefined) throw new Error("no socket");
    socket.dead = true;
    server.unreachable = true;
    link.wake();
    clock.advance(3000);
    expect(link.state).toMatchObject({ phase: "in", online: false });
    expect(names(link.state)).toEqual(["Dana"]);
  });

  it("knows its own rejoin from someone else's, through a reload", () => {
    const first = dana();
    const second = open();
    second.link.rejoin("m1");
    const count = (link: Link) =>
      link.state.snapshot?.members[0]?.rejoinCount ?? 0;
    expect(count(second.link)).toBe(1);
    expect(second.link.state.knownRejoins).toBe(1);
    expect(count(first.link)).toBe(1);
    expect(first.link.state.knownRejoins).toBe(0);
    first.link.stop();
    expect(open(first.saved).link.state.knownRejoins).toBe(0);
  });

  it("finds out that a silent socket is dead, and replaces it", () => {
    const { link } = dana();
    const socket = server.sockets.get(lastConn());
    if (socket === undefined) throw new Error("no socket");
    socket.dead = true;
    clock.advance(20_000);
    expect(link.state.online).toBe(true);
    clock.advance(11_000);
    expect(link.state.online).toBe(true);
    expect(server.connects).toBe(2);
    expect(server.names).toEqual(["Dana"]);
  });

  it("gives up a socket that never opens", () => {
    server.silent = true;
    const { link } = open();
    clock.advance(9_000);
    expect(server.connects).toBe(1);
    server.silent = false;
    clock.advance(3_000);
    expect(link.state.phase).toBe("choosing");
  });

  it("keeps a quiet socket that answers", () => {
    dana();
    clock.advance(10 * 60_000);
    expect(server.connects).toBe(1);
  });

  it("is the same member after the page is reloaded", () => {
    const { saved, link } = dana();
    link.stop();
    const again = open(saved).link;
    expect(again.state).toMatchObject({ phase: "in", memberId: "m1" });
    expect(server.names).toEqual(["Dana"]);
  });

  it("joins once, whichever reply is lost", () => {
    const { link } = open();
    server.loseReplies = 1;
    link.join("Dana", "driving");
    expect(link.state.phase).toBe("joining");
    server.cutAll();
    clock.advance(1000);
    expect(link.state).toMatchObject({ phase: "in", memberId: "m1" });
    expect(server.names).toEqual(["Dana"]);
  });

  it("joins once when the page is closed before the reply came", () => {
    const { link, saved } = open();
    server.loseReplies = 1;
    link.join("Dana", "driving");
    link.stop();
    const again = open(saved).link;
    expect(again.state).toMatchObject({ phase: "in", memberId: "m1" });
    expect(server.names).toEqual(["Dana"]);
  });

  it("does not start again after it was stopped", () => {
    const { link } = dana();
    link.stop();
    clock.advance(60_000);
    expect(server.connects).toBe(1);
    expect(clock.pending).toBe(0);
  });

  it("ignores a late event from a socket it gave up", () => {
    const { link } = dana();
    const old = server.sockets.get(lastConn());
    if (old === undefined) throw new Error("no socket");
    old.dead = true;
    clock.advance(31_000);
    const before = link.state;
    old.events.onClose();
    old.events.onMessage(JSON.stringify({ t: "left" }));
    expect(link.state).toBe(before);
  });
});

describe("sending", () => {
  it("sends the last position again once it is back", () => {
    const { link } = dana();
    server.cut(lastConn());
    link.position(TEL_AVIV);
    link.position(HAIFA);
    clock.advance(1000);
    expect(server.runtime.state?.members[0]?.position).toMatchObject(HAIFA);
    expect(
      server.received.filter((text) => text.includes('"position"')),
    ).toHaveLength(1);
  });

  it("holds a position from before the person joined", () => {
    const { link } = open();
    link.position(TEL_AVIV);
    link.join("Dana", "driving");
    expect(link.state.snapshot?.members[0]?.position).toMatchObject(TEL_AVIV);
  });

  it("says when a message could not go", () => {
    const { link } = dana();
    expect(link.send({ t: "mode", mode: "walking" })).toBe(true);
    server.cut(lastConn());
    expect(link.send({ t: "mode", mode: "cycling" })).toBe(false);
  });
});

describe("ending", () => {
  it("says it left only when the session says so, and forgets who it was", () => {
    const { link, saved } = dana();
    link.send({ t: "leave" });
    expect(link.state.phase).toBe("left");
    expect(saved.value).toBeNull();
    clock.advance(60_000);
    expect(server.connects).toBe(1);
  });

  it("asks for a name again when its member left from another browser", () => {
    const { link } = dana();
    const other = open().link;
    other.rejoin("m1");
    server.cut("c1");
    other.send({ t: "leave" });
    clock.advance(1000);
    expect(link.state).toMatchObject({ phase: "choosing", roster: [] });
  });

  it("tells everyone when one of them ends it, and the link opens nothing", () => {
    const first = dana();
    const second = open();
    second.link.join("Noa", "driving");
    first.link.send({ t: "end" });
    for (const { link, saved } of [first, second]) {
      expect(link.state.phase).toBe("ended");
      expect(saved.value).toBeNull();
    }
    expect(server.runtime.state).toBeNull();
    const late = open().link;
    expect(late.state.phase).toBe("not-found");
  });

  it("tells someone who slept through the end that it ended, not that the link is wrong", () => {
    const first = dana();
    const second = open();
    second.link.join("Noa", "driving");
    const socket = server.sockets.get(lastConn());
    if (socket === undefined) throw new Error("no socket");
    socket.dead = true;
    first.link.send({ t: "end" });
    second.link.wake();
    clock.advance(4000);
    expect(second.link.state.phase).toBe("ended");
  });

  it("stops when the session expires", () => {
    const { link } = dana();
    server.apply({ kind: "expire" });
    expect(link.state.phase).toBe("ended");
    clock.advance(60_000);
    expect(server.connects).toBe(1);
  });

  it("says the link opens nothing when there is no such session", () => {
    server.apply({ kind: "expire" });
    const { link } = open();
    expect(link.state.phase).toBe("not-found");
    clock.advance(60_000);
    expect(server.connects).toBe(1);
  });

  it("keeps trying while it cannot reach the session, and never takes that for a wrong link", () => {
    server.unreachable = true;
    const { link } = open();
    clock.advance(60_000);
    expect(link.state.phase).toBe("connecting");
    server.unreachable = false;
    clock.advance(10_000);
    expect(link.state.phase).toBe("choosing");
  });
});
