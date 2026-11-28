import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createDestinationStore,
  destinationPath,
  parseDestination,
} from "./destination-rtdb";
import type { Database } from "firebase/database";

const mockSet = vi.fn();
const mockRemove = vi.fn();
const mockUnsubscribe = vi.fn();

/** Plays a snapshot, or a cancellation, to the store's latest subscription. */
let emit: (value: unknown) => void = () => {};
let cancel: (error: Error) => void = () => {};
let watchedPath: string | undefined;
/** Plays `.info/connected` to the store. */
let emitConnected: (connected: boolean) => void = () => {};

vi.mock("firebase/database", () => ({
  ref: (_db: unknown, path?: string) => ({ path }),
  set: (r: unknown, v: unknown) => mockSet(r, v),
  remove: (r: unknown) => mockRemove(r),
  onValue: (
    r: { path?: string },
    onSnapshot: (snapshot: { val: () => unknown }) => void,
    onError: (error: Error) => void,
  ) => {
    if (r.path === ".info/connected") {
      emitConnected = (connected) => onSnapshot({ val: () => connected });
      return () => {};
    }
    watchedPath = r.path;
    emit = (value) => onSnapshot({ val: () => value });
    cancel = onError;
    return mockUnsubscribe;
  },
  serverTimestamp: () => SERVER_TIMESTAMP,
}));

/** Stands in for `serverTimestamp()`'s placeholder, which the server resolves. */
const SERVER_TIMESTAMP = { ".sv": "timestamp" };

const db = { _db: true } as unknown as Database;
const PATH = "sessions/ABC234/destination";
const POINT = { lat: 31.9, lng: 34.95 };

beforeEach(() => {
  vi.clearAllMocks();
  watchedPath = undefined;
  mockSet.mockResolvedValue(undefined);
  mockRemove.mockResolvedValue(undefined);
});

describe("parseDestination", () => {
  it("reads a stored record", () => {
    expect(
      parseDestination({ lat: 31.9, lng: 34.95, ts: 1000, by: "2" }),
    ).toEqual({ point: POINT, by: 2 });
  });

  it("reads nothing as nothing stored", () => {
    expect(parseDestination(null)).toBeNull();
    expect(parseDestination(undefined)).toBeNull();
    expect(parseDestination("31.9,34.95")).toBeNull();
  });

  // A snapshot is untrusted input: this point goes straight to the camera
  // and into a Directions request.
  it.each([
    { lat: 91, lng: 34.95 },
    { lat: 31.9, lng: -181 },
    { lat: Number.NaN, lng: 34.95 },
    { lat: "31.9", lng: 34.95 },
    { lng: 34.95 },
  ])("refuses a point off the globe: %j", (record) => {
    expect(parseDestination({ ...record, ts: 1000, by: "0" })).toBeNull();
  });

  it("keeps the point when it cannot tell who stored it", () => {
    for (const by of ["7", "x", 1, undefined]) {
      expect(parseDestination({ ...POINT, ts: 1000, by })).toEqual({
        point: POINT,
        by: null,
      });
    }
  });
});

describe("createDestinationStore", () => {
  it("lives at the session, not under a participant", () => {
    // Under a participant it would be deleted with their position when they
    // disconnect — and setting off is what disconnects them.
    expect(destinationPath("ABC234")).toBe(PATH);
  });

  it("writes the point, the writer's slot key and a server timestamp", async () => {
    const store = createDestinationStore(db);

    const result = await store.write("ABC234", 2, POINT);

    expect(result.ok).toBe(true);
    // Exactly the four fields the rules name: one more and the write is
    // refused; `by` a number and the rule cannot look the holder up.
    expect(mockSet).toHaveBeenCalledWith(
      { path: PATH },
      { lat: 31.9, lng: 34.95, ts: SERVER_TIMESTAMP, by: "2" },
    );
  });

  it("reports a rules denial as a denial, not as a network failure", async () => {
    mockSet.mockRejectedValue(
      new Error("PERMISSION_DENIED: Permission denied"),
    );
    const store = createDestinationStore(db);

    const result = await store.write("ABC234", 0, POINT);

    expect(result).toEqual({
      ok: false,
      error: {
        kind: "DENIED",
        detail: "PERMISSION_DENIED: Permission denied",
      },
    });
  });

  it("reports any other failure without throwing", async () => {
    mockSet.mockRejectedValue(new Error("socket closed"));
    const store = createDestinationStore(db);

    const result = await store.write("ABC234", 0, POINT);

    expect(result).toEqual({
      ok: false,
      error: { kind: "NETWORK", detail: "socket closed" },
    });
  });

  it("clears by removing the record", async () => {
    const store = createDestinationStore(db);

    const result = await store.clear("ABC234");

    expect(result.ok).toBe(true);
    expect(mockRemove).toHaveBeenCalledWith({ path: PATH });
  });

  it("reports a refused clear without throwing", async () => {
    mockRemove.mockRejectedValue(new Error("permission_denied"));
    const store = createDestinationStore(db);

    const result = await store.clear("ABC234");

    expect(result.ok).toBe(false);
  });

  // RTDB queues a write made while disconnected and sends it when the socket
  // returns. A Navigate tap with no signal would then land minutes later,
  // from a page in the background, over whatever the session agreed since.
  describe("while the socket is down", () => {
    function offlineStore() {
      const store = createDestinationStore(db);
      store.watch("ABC234", vi.fn(), vi.fn());
      emitConnected(false);
      return store;
    }

    it("refuses a write instead of queueing it", async () => {
      const store = offlineStore();

      const result = await store.write("ABC234", 0, POINT);

      expect(result).toEqual({
        ok: false,
        error: { kind: "NETWORK", detail: "offline" },
      });
      expect(mockSet).not.toHaveBeenCalled();
    });

    it("refuses a clear instead of queueing it", async () => {
      const store = offlineStore();

      const result = await store.clear("ABC234");

      expect(result.ok).toBe(false);
      expect(mockRemove).not.toHaveBeenCalled();
    });

    it("writes again once it is back", async () => {
      const store = offlineStore();
      emitConnected(true);

      const result = await store.write("ABC234", 0, POINT);

      expect(result.ok).toBe(true);
      expect(mockSet).toHaveBeenCalledTimes(1);
    });
  });

  it("follows the record: stored, replaced, cleared", () => {
    const store = createDestinationStore(db);
    const onChange = vi.fn();

    const stop = store.watch("ABC234", onChange, vi.fn());
    expect(watchedPath).toBe(PATH);

    emit({ ...POINT, ts: 1000, by: "0" });
    emit({ lat: 32, lng: 35, ts: 2000, by: "1" });
    emit(null);

    expect(onChange.mock.calls.map((call) => call[0])).toEqual([
      { point: POINT, by: 0 },
      { point: { lat: 32, lng: 35 }, by: 1 },
      null,
    ]);
    expect(stop).toBe(mockUnsubscribe);
  });

  it("hands a refused listener to the caller", () => {
    const store = createDestinationStore(db);
    const onError = vi.fn();
    store.watch("ABC234", vi.fn(), onError);

    const refusal = new Error("permission_denied");
    cancel(refusal);

    expect(onError).toHaveBeenCalledWith(refusal);
  });
});
