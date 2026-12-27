/**
 * What one visitor, one connection and one session may ask for, through the
 * real Worker and Durable Object, and that reaching a limit costs nobody in
 * the session anything.
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLOSE, LIMITS } from "../../src/core/types";
import {
  type Client,
  connect,
  createSession,
  dial,
  join,
  request,
  resume,
} from "./client";

const TEL_AVIV = { lat: 32.0853, lng: 34.7818, accuracyM: 12 };
const HAIFA = { lat: 32.794, lng: 34.9896, accuracyM: 20 };

describe("starting sessions", () => {
  // Addresses from the ranges set aside for examples.
  const from = (address: string) =>
    request("/api/sessions", {
      method: "POST",
      headers: { "CF-Connecting-IP": address },
    });

  it("is limited for one visitor and not for the next", async () => {
    const refused: Response[] = [];
    // Twice the limit and one: the count may start afresh once on the way.
    for (let i = 0; i < 61; i++) {
      const response = await from("203.0.113.7");
      if (response.status !== 201) refused.push(response);
    }
    expect(refused.length).toBeGreaterThan(0);
    expect(refused[0]?.status).toBe(429);
    expect(refused[0]?.headers.get("Retry-After")).toBe("60");
    expect((await from("198.51.100.4")).status).toBe(201);
  });
});

describe("connecting", () => {
  it("is limited for one visitor and not for the next", async () => {
    const from = (address: string) =>
      request("/api/sessions/ZZZZZZ/ws", {
        headers: { Upgrade: "websocket", "CF-Connecting-IP": address },
      });
    const statuses = new Set<number>();
    // Twice the limit and one: the count may start afresh once on the way.
    for (let i = 0; i < 601; i++) {
      const { status, webSocket } = await from("203.0.113.8");
      webSocket?.accept();
      webSocket?.close();
      statuses.add(status);
      if (status === 429) break;
    }
    expect(statuses).toEqual(new Set([101, 429]));
    const next = await from("198.51.100.5");
    expect(next.status).toBe(101);
    next.webSocket?.accept();
    next.webSocket?.close();
  });
});

describe("connections that have not shown the key", () => {
  it("are capped, and never take a member's place", async () => {
    const link = await createSession();
    const { client: dana } = await join(link, 1, "Dana");
    const silent: Client[] = [];
    for (let i = 0; i < LIMITS.strangers; i++) silent.push(await dial(link));
    const last = await dial(link);
    // Opened in the same millisecond, any of them can be the oldest.
    await vi.waitFor(() => {
      const closed = silent.filter(({ closeCode }) => closeCode !== null);
      expect(closed.map(({ closeCode }) => closeCode)).toEqual([CLOSE.noKey]);
      // Not that there is no session: it may be a member's phone, asleep.
      expect(closed[0]?.messages).toEqual([]);
    });

    last.send({ t: "open", key: link.key });
    expect((await last.take("hello")).roster).toHaveLength(1);
    dana.send({ t: "position", ...TEL_AVIV });
    await dana.until((s) => s.members[0]?.position !== null);
  });

  it("are closed when they stay silent", { timeout: 15_000 }, async () => {
    const link = await createSession();
    const { client: known } = await connect(link);
    const silent = await dial(link);
    expect(await silent.closed(LIMITS.strangerMs + 3000)).toBe(CLOSE.noKey);
    expect(silent.messages).toEqual([]);
    expect(known.closeCode).toBeNull();
  });
});

describe("a connection that sends without end", () => {
  it("is told, then closed, and its member stays", async () => {
    const link = await createSession();
    const { client } = await join(link, 1, "Dana");
    const other = await join(link, 2, "Noa");
    for (let i = 0; i < LIMITS.messages.burst + LIMITS.dropped + 50; i++) {
      client.send({ t: "mode", mode: i % 2 === 0 ? "walking" : "cycling" });
    }
    expect((await client.take("error")).code).toBe("slow-down");
    expect(await client.closed()).toBe(CLOSE.tooMuch);
    await other.client.until((s) => s.members[0]?.connected === false);
    const back = await resume(link, 1);
    expect(back.welcome.snapshot.members.map(({ name }) => name)).toEqual([
      "Dana",
      "Noa",
    ]);
  });
});

describe("searches", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete env.FAIR_POINT_URL;
    delete env.FAIR_POINT_TOKEN;
  });

  it(
    "are spaced out, and the newest wish is still answered",
    { timeout: 15_000 },
    async () => {
      const asked: string[] = [];
      env.FAIR_POINT_URL = "https://fair-point.test";
      env.FAIR_POINT_TOKEN = "secret";
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const body = await new Request(input, init).json<{
          people: { mode: string }[];
        }>();
        asked.push(body.people[0]?.mode ?? "");
        return Response.json(
          { error: "outside-area", id: "m2" },
          { status: 422 },
        );
      });
      const link = await createSession();
      const { client: dana } = await join(link, 1, "Dana");
      const { client: noa } = await join(link, 2, "Noa");
      dana.send({ t: "position", ...TEL_AVIV });
      noa.send({ t: "position", ...HAIFA });
      const modes = ["walking", "cycling"] as const;
      for (let i = 0; i < 16; i++) {
        const mode = modes[i % 2] ?? "walking";
        dana.send({ t: "mode", mode });
        await dana.until((s) => s.members[0]?.mode === mode);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      dana.send({ t: "mode", mode: "driving" });
      expect(asked.length).toBeGreaterThan(1);
      expect(asked.length).toBeLessThanOrEqual(LIMITS.searches.burst + 1);
      await vi.waitFor(() => expect(asked.at(-1)).toBe("driving"), {
        timeout: 8000,
        interval: 100,
      });
      expect(asked.length).toBeLessThanOrEqual(LIMITS.searches.burst + 2);
    },
  );

  it("are as many for places, also when the point stays", async () => {
    let askedPlaces = 0;
    env.FAIR_POINT_URL = "https://fair-point.test";
    env.FAIR_POINT_TOKEN = "secret";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const call = new Request(input, init);
      const { people, point } = await call.json<{
        people: { id: string }[];
        point?: unknown;
      }>();
      const common = { v: 1, basis: "free-flow", dataDate: null };
      if (call.url.endsWith("/v1/places")) {
        askedPlaces += 1;
        return Response.json({ ...common, point, places: [] });
      }
      return Response.json({
        ...common,
        kept: false,
        point: { lat: 32.44, lng: 34.91 },
        people: people.map(({ id }) => ({ id, seconds: 2400 })),
      });
    });
    const link = await createSession();
    const { client: dana } = await join(link, 1, "Dana");
    const { client: noa } = await join(link, 2, "Noa");
    dana.send({ t: "position", ...TEL_AVIV });
    noa.send({ t: "position", ...HAIFA });
    await vi.waitFor(() => expect(askedPlaces).toBe(1));
    // There and back again: the point still stands, and its list is gone.
    for (let i = 0; i < 12; i++) {
      dana.send({ t: "mode", mode: "walking" });
      dana.send({ t: "mode", mode: "driving" });
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    expect(askedPlaces).toBeGreaterThan(1);
    expect(askedPlaces).toBeLessThanOrEqual(LIMITS.searches.burst + 1);
  });
});
