/**
 * The reconnect promises, through the real Worker and Durable Object in
 * workerd with real WebSockets. The reducer's model test covers every order
 * of inputs; these cover what only the platform can show: sockets that
 * survive an eviction, storage that survives a crash, and the alarm.
 */
import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  CLOSE,
  LIMITS,
  type SessionState,
  type Snapshot,
} from "../../src/core/types";
import {
  connect,
  createSession,
  NOTHING_HERE,
  join,
  request,
  resume,
  socketPath,
  token,
  turnedAway,
  type Link,
} from "./client";

const TEL_AVIV = { lat: 32.0853, lng: 34.7818, accuracyM: 12 };
const HAIFA = { lat: 32.794, lng: 34.9896, accuracyM: 20 };

function stubFor({ code }: Link) {
  return env.SESSION.get(env.SESSION.idFromName(code));
}

/** Dana and Noa in a session, both with a position. */
async function twoPeople() {
  const link = await createSession();
  const dana = await join(link, 1, "Dana");
  const noa = await join(link, 2, "Noa");
  dana.client.send({ t: "position", ...TEL_AVIV });
  noa.client.send({ t: "position", ...HAIFA });
  // No fair point service is configured here, so the stand-in follows.
  const settled = (snapshot: Snapshot) => snapshot.meeting !== null;
  const seen = await noa.client.until(settled);
  await dana.client.until((snapshot) => snapshot.seq === seen.seq);
  return { link, dana, noa, seq: seen.seq };
}

describe("the Worker's routes", () => {
  it("creates a session with a code from the generator's alphabet", async () => {
    const { code, key } = await createSession();
    expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
    expect(key).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("refuses what is not a route", async () => {
    expect((await request("/api/nothing")).status).toBe(404);
    expect((await request("/api/sessions")).status).toBe(405);
    expect((await request("/api/sessions/abc/ws")).status).toBe(400);
    const link = await createSession();
    expect((await request(socketPath(link))).status).toBe(426);
  });

  it("has no route that says whether a session exists", async () => {
    const { code } = await createSession();
    expect((await request(`/api/sessions/${code}`)).status).toBe(404);
    expect((await request("/api/sessions/ZZZZZZ")).status).toBe(404);
  });
});

describe("a session with two people", () => {
  it("sends both the same snapshot", async () => {
    const { dana, noa } = await twoPeople();
    dana.client.send({ t: "mode", mode: "cycling" });
    const a = await dana.client.snapshot();
    const b = await noa.client.snapshot();
    expect(b).toEqual(a);
    expect(a.members).toMatchObject([
      { name: "Dana", mode: "cycling", connected: true, position: TEL_AVIV },
      { name: "Noa", mode: "driving", connected: true, position: HAIFA },
    ]);
  });

  it("keeps a member who drops, and takes them back with one message", async () => {
    const { link, dana, noa } = await twoPeople();
    noa.client.drop();
    const seen = await dana.client.until(
      (snapshot) => snapshot.members[1]?.connected === false,
    );
    expect(seen.members).toMatchObject([
      { name: "Dana", connected: true },
      { id: noa.memberId, name: "Noa", connected: false, position: HAIFA },
    ]);

    const back = await resume(link, 2, seen.seq);
    expect(back.welcome).toMatchObject({
      memberId: noa.memberId,
      serverBehind: false,
    });
    expect(back.welcome.snapshot.members).toMatchObject([
      { name: "Dana", connected: true, position: TEL_AVIV },
      { name: "Noa", connected: true, position: HAIFA },
    ]);
  });

  it("welcomes a join again when its first welcome never arrived", async () => {
    const link = await createSession();
    const first = await connect(link);
    first.client.send({ t: "join", token: token(1), name: "Dana" });
    first.client.drop();

    const second = await connect(link);
    second.client.send({ t: "join", token: token(1), name: "Dana" });
    const welcome = await second.client.take("welcome");
    expect(welcome.memberId).toBe("m1");
    expect(welcome.snapshot.members).toHaveLength(1);
  });

  it("lets a second browser context take up a member, and shows it to the others", async () => {
    const { link, dana, noa } = await twoPeople();
    const safari = await connect(link);
    expect(safari.hello.roster).toEqual([
      { id: dana.memberId, name: "Dana" },
      { id: noa.memberId, name: "Noa" },
    ]);
    safari.client.send({
      t: "rejoin",
      token: token(3),
      memberId: noa.memberId,
    });
    const welcome = await safari.client.take("welcome");
    expect(welcome.memberId).toBe(noa.memberId);

    const seen = await dana.client.until(
      (snapshot) => snapshot.seq === welcome.snapshot.seq,
    );
    expect(seen.members).toHaveLength(2);
    expect(seen.members[1]).toMatchObject({ rejoinCount: 1, position: HAIFA });

    // The first context's token still works.
    const whatsapp = await resume(link, 2);
    expect(whatsapp.welcome.memberId).toBe(noa.memberId);
  });

  it("stays one connected member while an old socket is still open", async () => {
    const { link, dana, noa } = await twoPeople();
    const again = await resume(link, 2);
    expect(again.welcome.snapshot.members).toHaveLength(2);
    noa.client.drop();
    dana.client.send({ t: "mode", mode: "walking" });
    const seen = await again.client.until(
      (snapshot) => snapshot.members[0]?.mode === "walking",
    );
    expect(seen.members[1]).toMatchObject({ name: "Noa", connected: true });
  });

  it("lets someone back in past sixteen sockets that nobody closed", async () => {
    const { link, dana, noa } = await twoPeople();
    // Two are open. The rest are what lost networks leave behind.
    for (let i = 2; i < LIMITS.connections; i++) await connect(link);
    // Dana's page is alive and says so. Noa's phone has gone silent.
    const pong = dana.client.nextPong();
    dana.client.sendRaw("ping");
    await pong;

    const back = await resume(link, 2);
    expect(back.welcome.memberId).toBe(noa.memberId);
    expect(await noa.client.closed()).toBe(CLOSE.crowdedOut);
    expect(dana.client.closeCode).toBeNull();
    expect(back.welcome.snapshot.members).toMatchObject([
      { name: "Dana", connected: true, position: TEL_AVIV },
      { name: "Noa", connected: true, position: HAIFA },
    ]);
  });

  // This runtime drops a closed socket from its list at once, so the mark that
  // `close` leaves on one is not what passes here. Cloudflare's may keep it.
  it("does not take a socket it closed for a live one after an eviction", async () => {
    const { link, dana, noa } = await twoPeople();
    const pong = dana.client.nextPong();
    dana.client.sendRaw("ping");
    await pong;
    for (let i = 2; i <= LIMITS.connections; i++) await connect(link);
    expect(await noa.client.closed()).toBe(CLOSE.crowdedOut);
    await evictDurableObject(stubFor(link));
    const back = await resume(link, 1);
    expect(back.welcome.snapshot.members).toMatchObject([
      { name: "Dana", connected: true },
      { name: "Noa", connected: false },
    ]);
  });

  it("removes a member only when they leave, and tells them", async () => {
    const { link, dana, noa } = await twoPeople();
    noa.client.send({ t: "leave" });
    await noa.client.take("left");
    expect(await noa.client.closed()).toBe(CLOSE.left);
    const seen = await dana.client.until(
      (snapshot) => snapshot.members.length === 1,
    );
    expect(seen.members.map((member) => member.name)).toEqual(["Dana"]);

    const { client } = await connect(link);
    client.send({ t: "resume", token: token(2) });
    expect(await client.take("error")).toEqual({
      t: "error",
      code: "unknown-token",
    });
    const record = await runInDurableObject(stubFor(link), (_object, state) =>
      state.storage.get<SessionState>("session"),
    );
    expect(JSON.stringify(record)).not.toContain(token(2));
  });

  it("ends for everyone when one of them says so, and keeps nothing", async () => {
    const { link, dana, noa } = await twoPeople();
    dana.client.send({ t: "end" });
    await noa.client.take("ended");
    await dana.client.take("ended");
    expect(await noa.client.closed()).toBe(CLOSE.ended);
    const left = await runInDurableObject(
      stubFor(link),
      async (_object, state) => ({
        keys: (await state.storage.list()).size,
        alarm: await state.storage.getAlarm(),
      }),
    );
    expect(left).toEqual({ keys: 0, alarm: null });
    expect(await turnedAway(link)).toEqual(NOTHING_HERE);
  });

  it("answers a binary frame and garbage with an error and carries on", async () => {
    const { dana } = await twoPeople();
    dana.client.sendRaw(new Uint8Array([1, 2, 3]).buffer);
    expect(await dana.client.take("error")).toEqual({
      t: "error",
      code: "bad-message",
    });
    dana.client.sendRaw("{");
    expect(await dana.client.take("error")).toEqual({
      t: "error",
      code: "bad-message",
    });
    dana.client.send({ t: "mode", mode: "cycling" });
    expect((await dana.client.snapshot()).members[0]?.mode).toBe("cycling");
  });

  it("refuses a sixth person", async () => {
    const link = await createSession();
    for (const [ctx, name] of [
      "Dana",
      "Noa",
      "Avi",
      "Lior",
      "Maya",
    ].entries()) {
      await join(link, ctx, name);
    }
    const sixth = await connect(link);
    expect(sixth.hello.full).toBe(true);
    sixth.client.send({ t: "join", token: token(9), name: "Tal" });
    expect(await sixth.client.take("error")).toEqual({
      t: "error",
      code: "session-full",
    });
  });
});

describe("eviction, crash and expiry", () => {
  it("keeps its sockets and its state when it is evicted while hibernating", async () => {
    const { link, dana, noa, seq } = await twoPeople();
    await evictDurableObject(stubFor(link));

    noa.client.send({ t: "mode", mode: "cycling" });
    const seen = await dana.client.snapshot();
    expect(seen.seq).toBe(seq + 1);
    expect(seen.members).toMatchObject([
      { name: "Dana", connected: true, position: TEL_AVIV },
      { name: "Noa", mode: "cycling", connected: true, position: HAIFA },
    ]);
  });

  it("keeps every member, position and the destination when it crashes", async () => {
    const { link, dana, noa } = await twoPeople();
    dana.client.send({
      t: "propose",
      lat: 32.43,
      lng: 34.92,
      label: "The bench",
    });
    const proposed = await noa.client.until(
      (snapshot) => snapshot.proposal !== null,
    );
    noa.client.send({ t: "accept", proposalId: proposed.proposal?.id ?? "" });
    const seen = await noa.client.until(
      (snapshot) => snapshot.destination !== null,
    );

    await evictDurableObject(stubFor(link), { webSockets: "close" });
    await dana.client.closed();
    await noa.client.closed();

    const back = await resume(link, 1, seen.seq);
    expect(back.welcome).toMatchObject({
      memberId: dana.memberId,
      serverBehind: false,
    });
    expect(back.welcome.snapshot.members).toMatchObject([
      { name: "Dana", connected: true, position: TEL_AVIV },
      { name: "Noa", connected: false, position: HAIFA },
    ]);
    expect(back.welcome.snapshot.destination).toMatchObject({
      lat: 32.43,
      lng: 34.92,
      label: "The bench",
      proposedBy: dana.memberId,
      acceptedBy: noa.memberId,
    });
    expect(back.welcome.snapshot.seq).toBeGreaterThan(seen.seq);
  });

  it("removes nothing when its alarm runs early", async () => {
    const { link, dana } = await twoPeople();
    await runDurableObjectAlarm(stubFor(link));
    dana.client.send({ t: "mode", mode: "walking" });
    expect((await dana.client.snapshot()).members).toHaveLength(2);
    const alarm = await runInDurableObject(stubFor(link), (_object, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm).not.toBeNull();
  });

  it("ends 24 hours after it was created: everyone is told, everything is deleted", async () => {
    const { link, dana, noa } = await twoPeople();
    const stub = stubFor(link);
    // The session was created 24 hours ago, as far as its record says.
    await runInDurableObject(stub, async (_object, state) => {
      const record = await state.storage.get<SessionState>("session");
      if (record === undefined) throw new Error("no record");
      await state.storage.put("session", {
        ...record,
        createdAt: record.createdAt - 24 * 60 * 60 * 1000,
        expiresAt: Date.now() - 1,
      });
    });
    await evictDurableObject(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    await dana.client.take("expired");
    await noa.client.take("expired");
    expect(await dana.client.closed()).toBe(CLOSE.expired);
    expect(await noa.client.closed()).toBe(CLOSE.expired);

    const left = await runInDurableObject(stub, async (_object, state) => ({
      keys: (await state.storage.list()).size,
      alarm: await state.storage.getAlarm(),
    }));
    expect(left).toEqual({ keys: 0, alarm: null });
    expect(await turnedAway(link)).toEqual(NOTHING_HERE);
  });
});
