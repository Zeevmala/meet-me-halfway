/**
 * The meeting point through the real Worker and Durable Object, with the fair
 * point service faked at `fetch`, and the link's secret at the front door.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Snapshot } from "../../src/core/types";
import {
  connect,
  createSession,
  join,
  request,
  resume,
  socketPath,
} from "./client";

const TEL_AVIV = { lat: 32.0853, lng: 34.7818, accuracyM: 12 };
const HAIFA = { lat: 32.794, lng: 34.9896, accuracyM: 20 };
const POINT = { lat: 32.4412, lng: 34.9101 };

interface Asked {
  current?: { lat: number; lng: number };
  people: { id: string; lat: number; lng: number; mode: string }[];
}

let asked: Asked[] = [];
let respond: (body: Asked) => Response | Promise<Response>;

function found({ people, current }: Asked, point = current ?? POINT): Response {
  return Response.json({
    v: 1,
    kept: point === current,
    point,
    people: people.map(({ id }, index) => ({ id, seconds: 2400 + index })),
    basis: "free-flow",
    dataDate: null,
  });
}

beforeEach(() => {
  asked = [];
  respond = (body) => found(body);
  env.FAIR_POINT_URL = "https://fair-point.test";
  env.FAIR_POINT_TOKEN = "secret";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const call = new Request(input, init);
    expect(call.url).toBe("https://fair-point.test/v1/fair-point");
    const body = await call.json<Asked>();
    asked.push(body);
    return respond(body);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  delete env.FAIR_POINT_URL;
  delete env.FAIR_POINT_TOKEN;
});

async function twoPlaced() {
  const link = await createSession();
  const dana = await join(link, 1, "Dana");
  const noa = await join(link, 2, "Noa");
  dana.client.send({ t: "position", ...TEL_AVIV });
  noa.client.send({ t: "position", ...HAIFA });
  return { link, dana, noa };
}

const hasMeeting = (snapshot: Snapshot) => snapshot.meeting !== null;

describe("the fair point", () => {
  it("reaches both phones, with each person's time", async () => {
    const { dana, noa } = await twoPlaced();
    const seen = await dana.client.until(hasMeeting);
    expect(seen.meeting).toMatchObject({
      kind: "point",
      ...POINT,
      basis: "free-flow",
      times: [
        { memberId: "m1", mode: "driving", seconds: 2400 },
        { memberId: "m2", mode: "driving", seconds: 2401 },
      ],
    });
    expect((await noa.client.until(hasMeeting)).meeting).toEqual(seen.meeting);
    expect(asked).toHaveLength(1);
    expect(Object.keys(asked[0]?.people[0] ?? {}).sort()).toEqual([
      "id",
      "lat",
      "lng",
      "mode",
    ]);
  });

  it("is asked for once more when a mode changed while it was being found", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    respond = async (body) => {
      if (asked.length === 1) await held;
      return found(body);
    };
    const { dana } = await twoPlaced();
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    dana.client.send({ t: "mode", mode: "walking" });
    await dana.client.until((s) => s.members[0]?.mode === "walking");
    release();
    const seen = await dana.client.until(hasMeeting);
    expect(asked).toHaveLength(2);
    expect(asked[1]?.people[0]?.mode).toBe("walking");
    expect(seen.meeting).toMatchObject({ times: [{ mode: "walking" }, {}] });
  });

  it("is the labelled middle by distance when the service is down", async () => {
    respond = () => Response.json({ error: "busy" }, { status: 503 });
    const { dana } = await twoPlaced();
    const seen = await dana.client.until(hasMeeting);
    expect(seen.meeting).toMatchObject({ basis: "straight-line", times: [] });
    expect(asked).toHaveLength(1);
  });

  it("is kept when the service goes down later", async () => {
    const { dana } = await twoPlaced();
    const before = await dana.client.until(hasMeeting);
    respond = () => Response.json({ error: "busy" }, { status: 503 });
    dana.client.send({ t: "position", ...TEL_AVIV, lat: TEL_AVIV.lat + 0.01 });
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    const after = await dana.client.until((s) => s.seq >= before.seq + 2);
    expect(after.meeting).toEqual(before.meeting);
  });

  it("is held still for someone who moves, and looked for afresh after a mode change", async () => {
    const { dana } = await twoPlaced();
    const first = await dana.client.until(hasMeeting);
    expect(asked[0]).not.toHaveProperty("current");

    dana.client.send({ t: "position", ...TEL_AVIV, lat: TEL_AVIV.lat + 0.01 });
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    expect(asked[1]?.current).toEqual(POINT);
    const second = await dana.client.until((s) => s.seq >= first.seq + 2);
    expect(second.meeting).toMatchObject(POINT);

    dana.client.send({ t: "mode", mode: "walking" });
    await vi.waitFor(() => expect(asked).toHaveLength(3));
    expect(asked[2]).not.toHaveProperty("current");
  });

  it("is a reason when someone is outside the covered area", async () => {
    respond = () =>
      Response.json({ error: "outside-area", id: "m2" }, { status: 422 });
    const { dana } = await twoPlaced();
    expect((await dana.client.until(hasMeeting)).meeting).toMatchObject({
      kind: "none",
      reason: "outside-area",
      memberId: "m2",
    });
  });

  it("is still there for someone who drops and comes back", async () => {
    const { link, dana, noa } = await twoPlaced();
    const seen = await dana.client.until(hasMeeting);
    noa.client.drop();
    await dana.client.until((s) => s.members[1]?.connected === false);
    const back = await resume(link, 2);
    expect(back.welcome.snapshot.meeting).toEqual(seen.meeting);
  });
});

describe("the link's secret", () => {
  it("opens the session, and a wrong one looks like no session at all", async () => {
    const link = await createSession();
    const status = async (path: string) => (await request(path)).status;
    const wrong = { ...link, key: "A".repeat(22) };
    expect(await status(`/api/sessions/${link.code}?k=${link.key}`)).toBe(204);
    expect(await status(`/api/sessions/${link.code}?k=${wrong.key}`)).toBe(404);
    expect(await status(`/api/sessions/${link.code}`)).toBe(404);
    expect(await status(`/api/sessions/ZZZZZZ?k=${link.key}`)).toBe(404);

    const upgrade = { headers: { Upgrade: "websocket" } };
    for (const path of [
      socketPath(wrong),
      `/api/sessions/${link.code}/ws`,
      socketPath({ ...link, code: "ZZZZZZ" }),
    ]) {
      const response = await request(path, upgrade);
      expect(response.status).toBe(404);
      expect(response.webSocket).toBeNull();
    }
  });

  it("is never in what a phone is sent", async () => {
    const link = await createSession();
    const { client } = await join(link, 1, "Dana");
    client.send({ t: "position", ...TEL_AVIV });
    await client.until((s) => s.members[0]?.position !== null);
    expect(JSON.stringify(client.messages)).not.toContain(link.key);
  });
});

describe("a phone asking whether its socket is alive", () => {
  it("gets pong", async () => {
    const { client } = await connect(await createSession());
    const pong = client.nextPong();
    client.sendRaw("ping");
    expect(await pong).toBe("pong");
  });
});
