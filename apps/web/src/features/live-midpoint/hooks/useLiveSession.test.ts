import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useLiveSession } from "./useLiveSession";
import type { SessionFailure } from "./useLiveSession";
import type { Result } from "../../../core/dag/result";

// ── Mock firebase/database ──
const mockSet = vi.fn();
const mockUpdate = vi.fn();
const mockGet = vi.fn();
const mockRemove = vi.fn();
const mockOnDisconnectRemove = vi.fn();
const mockRef = vi.fn((_db: unknown, path?: string) => ({ path }));
let onValueCallback: ((snap: { val: () => unknown }) => void) | null = null;
let onValueErrorCallback: ((err: Error) => void) | null = null;
const mockOnValueUnsub = vi.fn();

vi.mock("firebase/database", () => ({
  onValue: (
    _ref: unknown,
    onSnap: (snap: { val: () => unknown }) => void,
    onErr: (err: Error) => void,
  ) => {
    onValueCallback = onSnap;
    onValueErrorCallback = onErr;
    return mockOnValueUnsub;
  },
  ref: (_db: unknown, path?: string) => mockRef(_db, path),
  remove: (r: unknown) => mockRemove(r),
  onDisconnect: (r: unknown) => ({ remove: () => mockOnDisconnectRemove(r) }),
  set: (r: unknown, v: unknown) => mockSet(r, v),
  update: (r: unknown, v: unknown) => mockUpdate(r, v),
  get: (r: unknown) => mockGet(r),
  serverTimestamp: () => SERVER_TIMESTAMP,
}));

/** Stands in for `serverTimestamp()`'s placeholder, which the server resolves. */
const SERVER_TIMESTAMP = { ".sv": "timestamp" };

// ── Mock useFirebase ──
// Attestation is primed once at the composition root now, so the hook awaits
// a shared promise rather than calling `getToken` per handshake. Both are
// mutable and read inside the accessor so a case can vary them.
const mockDb = { _db: true };
let mockAppCheck: object | null = null;
let mockAppCheckReady: Promise<{ ok: boolean; reason: string }>;
vi.mock("../../../hooks/useFirebase", () => ({
  useFirebase: () => ({
    app: {},
    db: mockDb,
    appCheck: mockAppCheck,
    appCheckReady: mockAppCheckReady,
  }),
}));

// ── Mock the injected services: the presence writer and the destination
// store, which is `null` when the feature is switched off ──
const mockPresenceRemove = vi.fn();
const mockDestinationWrite = vi.fn();
const mockDestinationClear = vi.fn();
const mockDestinationUnsub = vi.fn();
let destinationChange: ((value: unknown) => void) | null = null;
let destinationError: ((error: unknown) => void) | null = null;
const mockDestinationWatch = vi.fn(
  (
    _code: string,
    onChange: (value: unknown) => void,
    onError: (error: unknown) => void,
  ) => {
    destinationChange = onChange;
    destinationError = onError;
    return mockDestinationUnsub;
  },
);
const destinationStore = {
  watch: mockDestinationWatch,
  write: mockDestinationWrite,
  clear: mockDestinationClear,
};
let mockDestinationStore: typeof destinationStore | null = destinationStore;
vi.mock("../../../components/ServicesProvider", () => ({
  useServices: () => ({
    presence: { write: vi.fn(), remove: mockPresenceRemove },
    destination: mockDestinationStore,
  }),
}));

/** Handshakes take a signal now, so an unmount can cancel the retry loop. */
const live = () => new AbortController().signal;

// ── Mock session-code: deterministic codes, the real validation ──
const mockGenerateCode = vi.fn(() => "ABC234");
vi.mock("../lib/session-code", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/session-code")>()),
  generateCode: () => mockGenerateCode(),
}));

/** Refuse creates under some codes, as the write-once rules do a taken one. */
function refuseCreatesUnder(test: (path: string) => boolean) {
  mockUpdate.mockImplementation((r: { path?: string }) =>
    test(r?.path ?? "")
      ? Promise.reject(new Error("Permission denied"))
      : Promise.resolve(undefined),
  );
}

/**
 * Resolve `get` per path.
 *
 * The join reads `created` and `creatorUid` one field at a time, and the slot
 * claim reads `sessions/{code}/slots`, so each path is answered separately
 * from `session` (the session as stored) and `slots` (what the claim sees).
 */
function mockSession(
  session: { created?: number; creatorUid?: string } | null,
  slots: Record<string, string> = {},
) {
  mockGet.mockImplementation((r: { path?: string }) => {
    const path = r?.path ?? "";
    const field = /\/(created|creatorUid)$/.exec(path);
    if (field) {
      const name = field[1] as "created" | "creatorUid";
      return Promise.resolve({ val: () => session?.[name] ?? null });
    }
    if (path.endsWith("/slots")) {
      return Promise.resolve({ val: () => slots });
    }
    // A single index. `claimSlot` re-reads the one it was refused to tell a
    // lost race from a structural denial, and RTDB answers null for an
    // unclaimed index — so the mock has to as well, or every refusal looks
    // like a lost race and the distinction under test disappears.
    const index = /\/slots\/(\d+)$/.exec(path);
    if (index) {
      return Promise.resolve({ val: () => slots[index[1]] ?? null });
    }
    return Promise.resolve({ val: () => session });
  });
}

/**
 * Deny the join's session reads, as the rules do for a missing or expired
 * session, and answer the read probe as the rules would for this device: any
 * signed-in client may read it, a device turned away may read nothing.
 */
function denySessionReads({ deviceMayRead }: { deviceMayRead: boolean }) {
  mockGet.mockImplementation((r: { path?: string }) =>
    r?.path === "probe" && deviceMayRead
      ? Promise.resolve({ val: () => null })
      : Promise.reject(
          Object.assign(new Error("Permission denied"), {
            code: "PERMISSION_DENIED",
          }),
        ),
  );
}

const TEST_UID = "user-abc-123";
const PARTNER_UID = "user-xyz-789";
const PARTNER_UID_2 = "user-def-456";
const PARTNER_UID_3 = "user-ghi-012";
const PARTNER_UID_4 = "user-jkl-345";

beforeEach(() => {
  vi.clearAllMocks();
  onValueCallback = null;
  onValueErrorCallback = null;
  mockSet.mockResolvedValue(undefined);
  mockUpdate.mockResolvedValue(undefined);
  mockRemove.mockResolvedValue(undefined);
  mockOnDisconnectRemove.mockResolvedValue(undefined);
  mockPresenceRemove.mockReset();
  mockDestinationStore = destinationStore;
  destinationChange = null;
  destinationError = null;
  mockDestinationWrite.mockResolvedValue({ ok: true, value: undefined });
  mockDestinationClear.mockResolvedValue({ ok: true, value: undefined });
  mockAppCheck = null;
  mockAppCheckReady = Promise.resolve({ ok: true, reason: "token" });

  // Mock window.location and history
  vi.stubGlobal("location", { href: "http://localhost:5173/", search: "" });
  vi.stubGlobal("history", { replaceState: vi.fn() });
});

describe("useLiveSession", () => {
  it("starts idle with no code or index", () => {
    const { result } = renderHook(() => useLiveSession(TEST_UID));

    expect(result.current.status).toBe("idle");
    expect(result.current.code).toBeNull();
    expect(result.current.ownIndex).toBeNull();
    expect(result.current.participants).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  describe("createSession", () => {
    // As three sequential writes, a failure between them left `created`
    // without its slot 0: a session whose code nobody could use.
    it("creates the session in one atomic, server-stamped write", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });

      expect(mockUpdate).toHaveBeenCalledTimes(1);
      expect(mockUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ path: "sessions/ABC234" }),
        {
          created: SERVER_TIMESTAMP,
          creatorUid: TEST_UID,
          "slots/0": TEST_UID,
        },
      );
      expect(mockSet).not.toHaveBeenCalled();
    });

    /** An `update` that lands only when the test says so. */
    function deferredUpdate() {
      let land: () => void = () => {};
      const write = () =>
        new Promise<void>((resolve) => {
          land = () => resolve();
        });
      return { write, land: () => land() };
    }

    // The code and its share buttons used to appear before this write. A
    // creator whose write had not landed — slow, unable to connect at all —
    // handed out a link the rules refuse to every joiner, and the other phone
    // read "Session not found".
    it("exposes no code, so nothing to share, until the create has landed", async () => {
      const update = deferredUpdate();
      mockUpdate.mockImplementation(update.write);
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      let pending!: Promise<Result<string, SessionFailure>>;
      act(() => {
        pending = result.current.createSession(live());
      });
      await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1));

      expect(result.current.status).toBe("connecting");
      expect(result.current.code).toBeNull();
      expect(result.current.ownIndex).toBeNull();
      expect(history.replaceState).not.toHaveBeenCalled();

      await act(async () => {
        update.land();
        await pending;
      });

      expect(result.current.status).toBe("ready");
      expect(result.current.code).toBe("ABC234");
      expect(result.current.ownIndex).toBe(0);
    });

    // A taken code is redrawn; a link to the first one would have named a
    // stranger's session, or nobody's.
    it("never shows a code it had to redraw", async () => {
      mockGenerateCode
        .mockReturnValueOnce("ABC234")
        .mockReturnValueOnce("XYZ789");
      const update = deferredUpdate();
      mockUpdate
        .mockRejectedValueOnce(new Error("Permission denied"))
        .mockImplementationOnce(update.write);
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      let pending!: Promise<Result<string, SessionFailure>>;
      act(() => {
        pending = result.current.createSession(live());
      });
      await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(2));

      expect(result.current.code).toBeNull();

      await act(async () => {
        update.land();
        await pending;
      });

      expect(result.current.code).toBe("XYZ789");
    });

    it("publishes nothing when torn down while the write was in flight", async () => {
      const update = deferredUpdate();
      mockUpdate.mockImplementation(update.write);
      const controller = new AbortController();
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      let pending!: Promise<Result<string, SessionFailure>>;
      act(() => {
        pending = result.current.createSession(controller.signal);
      });
      await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1));
      controller.abort();

      let outcome: Result<string, SessionFailure> | undefined;
      await act(async () => {
        update.land();
        outcome = await pending;
      });

      expect(outcome).toEqual({
        ok: false,
        error: { code: "CREATE_FAILED", details: "aborted" },
      });
      expect(result.current.code).toBeNull();
      expect(result.current.error).toBeNull();
      expect(history.replaceState).not.toHaveBeenCalled();
      expect(mockRef).not.toHaveBeenCalledWith(
        mockDb,
        "sessions/ABC234/participants",
      );
    });

    it("sets ownIndex to 0 and phase to 'waiting'", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });

      expect(result.current.ownIndex).toBe(0);
      expect(result.current.status).toBe("ready");
      expect(result.current.code).toBe("ABC234");
    });

    it("returns the generated session code", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      let code: Result<string, SessionFailure> | undefined;
      await act(async () => {
        code = await result.current.createSession(live());
      });

      expect(code).toEqual({ ok: true, value: "ABC234" });
    });

    it("updates URL with session code", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });

      expect(history.replaceState).toHaveBeenCalledWith(
        null,
        "",
        "http://localhost:5173/?code=ABC234",
      );
    });

    // Written up front, the code stayed in the URL after a failed create, so
    // Retry reloaded into a join of a session that was never created.
    it("leaves the URL alone when the create fails", async () => {
      mockUpdate.mockRejectedValue(new Error("Permission denied"));
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });

      expect(result.current.error).toBe("CREATE_FAILED");
      expect(history.replaceState).not.toHaveBeenCalled();
    });

    // A taken code used to fail the create, and the Retry after it reloaded
    // into that code — joining a stranger's session while it was live.
    it("draws another code when the first is already taken", async () => {
      mockGenerateCode
        .mockReturnValueOnce("ABC234")
        .mockReturnValueOnce("XYZ789");
      refuseCreatesUnder((path) => path === "sessions/ABC234");
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      let created: Result<string, SessionFailure> | undefined;
      await act(async () => {
        created = await result.current.createSession(live());
      });

      expect(created).toEqual({ ok: true, value: "XYZ789" });
      expect(result.current.code).toBe("XYZ789");
      expect(mockUpdate).toHaveBeenCalledTimes(2);
      expect(mockUpdate).toHaveBeenLastCalledWith(
        expect.objectContaining({ path: "sessions/XYZ789" }),
        expect.objectContaining({ creatorUid: TEST_UID }),
      );
      expect(history.replaceState).toHaveBeenCalledWith(
        null,
        "",
        "http://localhost:5173/?code=XYZ789",
      );
    });

    it("gives up after three taken codes", async () => {
      refuseCreatesUnder(() => true);
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });

      expect(result.current.error).toBe("CREATE_FAILED");
      expect(mockGenerateCode).toHaveBeenCalledTimes(3);
      expect(mockUpdate).toHaveBeenCalledTimes(3);
    });

    // Only a refusal means the code is taken. A transient failure is retried
    // under the same code; drawing a new one there would abandon a create
    // that may yet land.
    it("retries a transient failure under the same code", async () => {
      vi.useFakeTimers();
      try {
        mockUpdate
          .mockRejectedValueOnce({ code: "unavailable" })
          .mockResolvedValue(undefined);
        const { result } = renderHook(() => useLiveSession(TEST_UID));

        let created: Result<string, SessionFailure> | undefined;
        await act(async () => {
          const pending = result.current.createSession(live());
          await vi.runAllTimersAsync();
          created = await pending;
        });

        expect(created).toEqual({ ok: true, value: "ABC234" });
        expect(mockGenerateCode).toHaveBeenCalledTimes(1);
        const paths = mockUpdate.mock.calls.map(
          ([r]) => (r as { path: string }).path,
        );
        expect(paths).toEqual(["sessions/ABC234", "sessions/ABC234"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("starts listening for participants after create", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });

      expect(mockRef).toHaveBeenCalledWith(
        mockDb,
        "sessions/ABC234/participants",
      );
    });

    it("sets phase to error if RTDB write fails", async () => {
      mockUpdate.mockRejectedValue(new Error("Permission denied"));

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        try {
          await result.current.createSession(live());
        } catch {
          // Expected to throw
        }
      });

      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("CREATE_FAILED");
    });

    // Regression: the participants listener must attach only once slot 0 is
    // ours. Only slot holders may read the participants, so a listener
    // attached before the write is rejected with permission_denied.
    it("does not attach the participants listener when the create write fails", async () => {
      mockUpdate.mockRejectedValue(new Error("Permission denied"));

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        try {
          await result.current.createSession(live());
        } catch {
          // Expected to throw
        }
      });

      expect(mockRef).not.toHaveBeenCalledWith(
        mockDb,
        "sessions/ABC234/participants",
      );
    });
  });

  describe("joinSession", () => {
    // The code becomes a database path, and a mangled one used to fall
    // through to creating a session instead — the joiner sat alone, believing
    // they had joined.
    it("refuses a code the app could not have generated, before reading anything", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      let joined: Result<string, SessionFailure> | undefined;
      await act(async () => {
        joined = await result.current.joinSession("!!INVALID", live());
      });

      expect(joined).toEqual({
        ok: false,
        error: { code: "INVALID_CODE", details: null },
      });
      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("INVALID_CODE");
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockSet).not.toHaveBeenCalled();
    });

    // The next rules release lets only slot holders read `participants`, and a
    // joiner holds no slot until the claim. A read of the whole session node
    // would include `participants` and be refused for every joiner, so the
    // join must reach for the fields it needs and nothing else.
    it("never reads the whole session node", async () => {
      mockSession(
        { created: Date.now(), creatorUid: "creator-uid" },
        { "0": "creator-uid" },
      );

      const { result } = renderHook(() => useLiveSession(TEST_UID));
      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      const paths = mockGet.mock.calls.map(
        ([r]) => (r as { path: string }).path,
      );
      expect(result.current.status).toBe("ready");
      expect(paths).not.toContain("sessions/XYZ789");
      expect(paths).not.toContain("sessions/XYZ789/participants");
    });

    // These two drive an empty snapshot, which the live rules never produce —
    // they deny the read first (see "session read is denied" below). They cover
    // the defensive branch, which is kept because it is what a future relaxed
    // `.read` would hit; they are not the production path.
    it("sets phase to error if session doesn't exist", async () => {
      mockSession(null);

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("SESSION_NOT_FOUND");
    });

    it("sets phase to error if session has no creatorUid", async () => {
      mockSession({ created: Date.now() });

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("SESSION_NOT_FOUND");
    });

    it("reports SESSION_NOT_FOUND when the session read is denied", async () => {
      // The production shape, and the one the other two tests cannot reach.
      // `.read` is `created > now - 24h`; for a session that was never written
      // `created` is null and RTDB compares null to a number as false, so the
      // read is DENIED rather than resolving empty. Until this was classified
      // at the read itself, a mistyped code or a day-old link fell through to
      // the shared catch and told the user their browser was blocking storage.
      denySessionReads({ deviceMayRead: true });

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("SESSION_NOT_FOUND");
    });

    // The same denial comes back when it is the device being turned away — no
    // auth token on the socket, App Check enforcement refusing it — and
    // "Session not found" sent people off for a new link that would fail the
    // same way. The probe is what tells the two apart.
    it("blames the device, not the session, when it may read nothing at all", async () => {
      denySessionReads({ deviceMayRead: false });

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(mockGet).toHaveBeenCalledWith(
        expect.objectContaining({ path: "probe" }),
      );
      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("JOIN_PERMISSION_DENIED");
    });

    it("does not claim SESSION_FULL when a refused slot stays empty", async () => {
      // The 2026-09-11 outage in miniature: the deployed rules had no `.write`
      // under `slots`, so every claim was denied while the session sat nearly
      // empty. claimSlot swallowed each rejection as a lost race, exhausted its
      // attempts and returned null — which joinSession reported as "session is
      // full (5 participants max)" about a session holding one person. A
      // refusal that leaves the index unheld is an error, not a race.
      mockSession(
        { created: Date.now(), creatorUid: "creator-uid" },
        { "0": "creator-uid" },
      );
      mockSet.mockRejectedValue(
        Object.assign(new Error("Permission denied"), {
          code: "PERMISSION_DENIED",
        }),
      );

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("error");
      expect(result.current.error).not.toBe("SESSION_FULL");
      expect(result.current.error).toBe("JOIN_PERMISSION_DENIED");
    });

    it("advances to the next index when a claim genuinely loses the race", async () => {
      // The other side of the same distinction: refused, but somebody is in
      // the index afterwards. That one really is a lost race, and the claim
      // must move on rather than surface an error.
      const slots: Record<string, string> = { "0": "creator-uid" };
      mockSession({ created: Date.now(), creatorUid: "creator-uid" }, slots);
      mockSet.mockImplementationOnce(() => {
        slots["1"] = PARTNER_UID; // the winner's write lands first
        return Promise.reject(
          Object.assign(new Error("Permission denied"), {
            code: "PERMISSION_DENIED",
          }),
        );
      });

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("ready");
      expect(result.current.ownIndex).toBe(2);
    });

    it("reports SESSION_FULL when all five slots are claimed", async () => {
      // The cap is now the database's: five write-once keys exist and every
      // one is taken by somebody else, so claimSlot has nothing to claim.
      mockSession(
        { created: Date.now(), creatorUid: "creator-uid" },
        {
          "0": "creator-uid",
          "1": PARTNER_UID,
          "2": PARTNER_UID_2,
          "3": PARTNER_UID_3,
          "4": PARTNER_UID_4,
        },
      );

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("SESSION_FULL");
    });

    it("claims a slot and sets ownIndex on successful join", async () => {
      mockSession(
        { created: Date.now(), creatorUid: "creator-uid" },
        { "0": "creator-uid" },
      );

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(mockSet).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "sessions/XYZ789/slots/1",
        }),
        TEST_UID,
      );
      expect(result.current.ownIndex).toBeGreaterThanOrEqual(1);
      expect(result.current.code).toBe("XYZ789");
    });

    it("sets phase to 'connected' if another participant has data", async () => {
      const creatorUid = "creator-uid";
      mockSession({ created: Date.now(), creatorUid }, { "0": creatorUid });

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("ready");
    });

    it("sets phase to error if session is expired (>24h)", async () => {
      const expiredTime = Date.now() - 25 * 60 * 60 * 1000;
      mockSession({
        created: expiredTime,
        creatorUid: "creator-uid",
      });

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("SESSION_EXPIRED");
    });

    it("joins successfully if session is less than 24h old", async () => {
      const recentTime = Date.now() - 23 * 60 * 60 * 1000;
      mockSession(
        { created: recentTime, creatorUid: "creator-uid" },
        { "0": "creator-uid" },
      );

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("ready");
      expect(result.current.ownIndex).toBeGreaterThanOrEqual(1);
    });

    it("joins successfully if session has no created field (graceful)", async () => {
      mockSession({ creatorUid: "creator-uid" }, { "0": "creator-uid" });

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("ready");
      expect(result.current.ownIndex).toBeGreaterThanOrEqual(1);
    });

    it("rejects session at exact 24h boundary", async () => {
      const exactBoundary = Date.now() - 24 * 60 * 60 * 1000 - 1;
      mockSession({
        created: exactBoundary,
        creatorUid: "creator-uid",
      });

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("SESSION_EXPIRED");
    });

    it("sets phase to 'waiting' if no other participant has data", async () => {
      mockSession(
        { created: Date.now(), creatorUid: "creator-uid" },
        { "0": "creator-uid" },
      );

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("ready");
    });

    it("reuses the slot it already holds when rejoining", async () => {
      mockSession(
        { created: Date.now(), creatorUid: "creator-uid" },
        { "0": "creator-uid", "1": TEST_UID },
      );

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("ready");
      expect(result.current.ownIndex).toBe(1);
      // Idempotent: holding a slot already means claiming nothing.
      expect(mockSet).not.toHaveBeenCalledWith(
        expect.objectContaining({ path: "sessions/XYZ789/slots/1" }),
        TEST_UID,
      );
    });
  });

  describe("App Check attestation", () => {
    it("does NOT relabel an opaque join failure when attestation failed", async () => {
      // Regression: this used to promote to JOIN_PERMISSION_DENIED, telling
      // the user their browser was blocking storage or attestation. With App
      // Check reporting ~89% of RTDB requests unverified, that promotion fired
      // on nearly every device and hid the real cause — it took a three-day
      // outage to notice the rules were simply stale. A failed attestation is
      // telemetry, not a verdict about the user's browser.
      mockAppCheck = { _appCheck: true };
      mockAppCheckReady = Promise.resolve({ ok: false, reason: "error" });
      // Opaque error: matches neither permission nor network patterns,
      // so classifyJoinError returns the catch-all JOIN_FAILED.
      mockGet.mockRejectedValue(new Error("Something went wrong"));

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("JOIN_FAILED");
    });

    it("keeps the generic JOIN_FAILED when attestation succeeded", async () => {
      mockAppCheck = { _appCheck: true };
      mockGet.mockRejectedValue(new Error("Something went wrong"));

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("JOIN_FAILED");
    });

    it("waits for the shared attestation promise before touching RTDB", async () => {
      // The barrier that keeps the handshake behind attestation. It is shared
      // with `useNetworkStatus`, so one reCAPTCHA round trip covers the whole
      // page rather than one per handshake as the old 5s race did.
      let settle!: (o: { ok: boolean; reason: string }) => void;
      mockAppCheckReady = new Promise((resolve) => {
        settle = resolve;
      });
      mockSession(
        { created: Date.now(), creatorUid: "creator-uid" },
        { "0": "creator-uid" },
      );

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      let joined = false;
      await act(async () => {
        void result.current.joinSession("XYZ789", live()).then(() => {
          joined = true;
        });
      });

      expect(mockGet).not.toHaveBeenCalled();
      expect(joined).toBe(false);

      await act(async () => {
        settle({ ok: true, reason: "token" });
      });

      expect(joined).toBe(true);
      expect(result.current.ownIndex).toBe(1);
    });

    it("still completes the handshake when attestation never succeeds", async () => {
      // Unattested traffic is fine while enforcement is off, and blocking the
      // join on a blocked reCAPTCHA would be strictly worse than proceeding.
      mockAppCheck = { _appCheck: true };
      mockAppCheckReady = Promise.resolve({ ok: false, reason: "timeout" });
      mockSession(
        { created: Date.now(), creatorUid: "creator-uid" },
        { "0": "creator-uid" },
      );

      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.joinSession("XYZ789", live());
      });

      expect(result.current.status).toBe("ready");
      expect(result.current.ownIndex).toBe(1);
    });
  });

  describe("listenForParticipants", () => {
    it("sets participants when other users appear", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });

      act(() => {
        onValueCallback?.({
          val: () => ({
            "0": {
              uid: TEST_UID,
              lat: 32.08,
              lng: 34.78,
              accuracy: 10,
              ts: 1000,
            },
            "1": {
              uid: PARTNER_UID,
              lat: 31.76,
              lng: 35.21,
              accuracy: 15,
              ts: Date.now(),
            },
          }),
        });
      });

      expect(result.current.participants).toHaveLength(1);
      expect(result.current.participants[0].position).toEqual({
        lat: 31.76,
        lng: 35.21,
      });
      expect(result.current.participants[0].accuracy).toBe(15);
      expect(result.current.status).toBe("ready");
    });

    it("handles multiple participants", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });

      const now = Date.now();
      act(() => {
        onValueCallback?.({
          val: () => ({
            "0": {
              uid: TEST_UID,
              lat: 32.08,
              lng: 34.78,
              accuracy: 10,
              ts: now,
            },
            "1": {
              uid: PARTNER_UID,
              lat: 31.76,
              lng: 35.21,
              accuracy: 15,
              ts: now,
            },
            "2": {
              uid: PARTNER_UID_2,
              lat: 31.5,
              lng: 34.9,
              accuracy: 20,
              ts: now,
            },
            "3": {
              uid: PARTNER_UID_3,
              lat: 32.1,
              lng: 35.0,
              accuracy: 12,
              ts: now,
            },
          }),
        });
      });

      expect(result.current.participants).toHaveLength(3);
      expect(result.current.status).toBe("ready");
    });

    it("clears participants when data is null", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });

      // First connect
      act(() => {
        onValueCallback?.({
          val: () => ({
            "0": {
              uid: TEST_UID,
              lat: 32.08,
              lng: 34.78,
              accuracy: 10,
              ts: 1000,
            },
            "1": {
              uid: PARTNER_UID,
              lat: 31.76,
              lng: 35.21,
              accuracy: 15,
              ts: Date.now(),
            },
          }),
        });
      });

      expect(result.current.status).toBe("ready");

      act(() => {
        onValueCallback?.({ val: () => null });
      });

      expect(result.current.participants).toEqual([]);
    });

    it("sets phase to error on connection error", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });

      act(() => {
        onValueErrorCallback?.(new Error("Permission denied"));
      });

      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("CONNECTION_ERROR");
    });

    it("only own uid in participants means no others found", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });

      act(() => {
        onValueCallback?.({
          val: () => ({
            [TEST_UID]: { lat: 32.08, lng: 34.78, accuracy: 10, ts: 1000 },
          }),
        });
      });

      expect(result.current.participants).toEqual([]);
      expect(result.current.status).toBe("ready");
    });
  });

  describe("cleanup", () => {
    it("removes own participant data from RTDB", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });

      act(() => {
        result.current.cleanup();
      });

      // Removal goes through the injected presence writer, keyed by the slot
      // we hold. The `slots/{i}` claim itself is deliberately left in place.
      expect(mockPresenceRemove).toHaveBeenCalledWith("ABC234", 0);
    });

    it("unsubscribes from onValue listener", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });

      act(() => {
        result.current.cleanup();
      });

      expect(mockOnValueUnsub).toHaveBeenCalled();
    });

    it("withdraw removes own presence and keeps listening", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      await act(async () => {
        await result.current.createSession(live());
      });
      // The handshake detaches listeners of its own; count from here.
      const unsubscribesBefore = mockOnValueUnsub.mock.calls.length;

      act(() => {
        result.current.withdraw();
      });

      expect(mockPresenceRemove).toHaveBeenCalledWith("ABC234", 0);
      expect(mockOnValueUnsub).toHaveBeenCalledTimes(unsubscribesBefore);
    });

    it("does not remove presence if no session code", () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      act(() => {
        result.current.cleanup();
      });

      expect(mockPresenceRemove).not.toHaveBeenCalled();
    });
  });

  describe("handshake cancellation", () => {
    it("reports an aborted create without recording a UI error", async () => {
      const controller = new AbortController();
      controller.abort();
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      let outcome: Awaited<
        ReturnType<typeof result.current.createSession>
      > | null = null;
      await act(async () => {
        outcome = await result.current.createSession(controller.signal);
      });

      // An unmount mid-handshake used to leave a three-attempt backoff running
      // against a dead component and then set error state on it.
      expect(outcome).toEqual({
        ok: false,
        error: { code: "CREATE_FAILED", details: "aborted" },
      });
      expect(result.current.error).toBeNull();
    });

    it("reports an aborted join without recording a UI error", async () => {
      const controller = new AbortController();
      controller.abort();
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      let outcome: Awaited<
        ReturnType<typeof result.current.joinSession>
      > | null = null;
      await act(async () => {
        outcome = await result.current.joinSession("ABC234", controller.signal);
      });

      expect(outcome).toEqual({
        ok: false,
        error: { code: "JOIN_FAILED", details: "aborted" },
      });
      expect(result.current.error).toBeNull();
    });
  });

  /**
   * The database deletes a position the moment its connection drops, so
   * someone who switches apps simply stops being in the snapshot. That used
   * to be all this hook knew, and the page read it as "nobody has joined".
   */
  describe("people who leave the app without leaving the session", () => {
    const record = (uid: string, name?: string) => ({
      uid,
      lat: 31.76,
      lng: 35.21,
      accuracy: 15,
      ts: 1000,
      ...(name === undefined ? {} : { name }),
    });

    async function created() {
      const hook = renderHook(() => useLiveSession(TEST_UID));
      await act(async () => {
        await hook.result.current.createSession(live());
      });
      return hook;
    }

    it("lists nobody as away before anyone has been seen", async () => {
      const { result } = await created();

      act(() => onValueCallback?.({ val: () => null }));

      expect(result.current.away).toEqual([]);
    });

    it("keeps someone whose position was deleted, by slot and name only", async () => {
      const { result } = await created();
      act(() =>
        onValueCallback?.({
          val: () => ({
            "0": record(TEST_UID),
            "1": record(PARTNER_UID, "Dana"),
          }),
        }),
      );
      expect(result.current.away).toEqual([]);

      act(() => onValueCallback?.({ val: () => ({ "0": record(TEST_UID) }) }));

      expect(result.current.participants).toEqual([]);
      // No position: where they were is not kept once the database drops it.
      expect(result.current.away).toEqual([{ index: 1, name: "Dana" }]);
    });

    it("does the same when the whole node empties", async () => {
      const { result } = await created();
      act(() =>
        onValueCallback?.({
          val: () => ({ "2": record(PARTNER_UID, "Dana") }),
        }),
      );

      act(() => onValueCallback?.({ val: () => null }));

      expect(result.current.away).toEqual([{ index: 2, name: "Dana" }]);
    });

    it("stops listing them the moment they report again", async () => {
      const { result } = await created();
      const both = { "0": record(TEST_UID), "1": record(PARTNER_UID, "Dana") };
      act(() => onValueCallback?.({ val: () => both }));
      act(() => onValueCallback?.({ val: () => ({ "0": record(TEST_UID) }) }));
      expect(result.current.away).toHaveLength(1);

      act(() => onValueCallback?.({ val: () => both }));

      expect(result.current.away).toEqual([]);
      expect(result.current.participants).toHaveLength(1);
    });

    it("keeps the same array through heartbeats that change nothing", async () => {
      const { result } = await created();
      act(() =>
        onValueCallback?.({
          val: () => ({
            "1": record(PARTNER_UID, "Dana"),
            "2": record(PARTNER_UID_2, "Omer"),
          }),
        }),
      );
      const onlyOmer = () => ({ "2": { ...record(PARTNER_UID_2, "Omer") } });
      act(() => onValueCallback?.({ val: onlyOmer }));
      const before = result.current.away;

      act(() => onValueCallback?.({ val: onlyOmer }));

      expect(result.current.away).toBe(before);
    });
  });

  describe("the stored destination", () => {
    const POINT = { lat: 31.9, lng: 34.95 };

    async function joined() {
      mockSession({ created: Date.now(), creatorUid: PARTNER_UID }, {});
      const hook = renderHook(() => useLiveSession(TEST_UID));
      await act(async () => {
        await hook.result.current.joinSession("ABC234", live());
      });
      return hook;
    }

    it("is followed only once the session is joined", async () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));
      expect(mockDestinationWatch).not.toHaveBeenCalled();

      await act(async () => {
        await result.current.createSession(live());
      });

      expect(mockDestinationWatch).toHaveBeenCalledTimes(1);
      expect(mockDestinationWatch.mock.calls[0]?.[0]).toBe("ABC234");
      expect(result.current.canStoreDestination).toBe(true);
    });

    it("reports what the session stored, and its clearing", async () => {
      const { result } = await joined();
      expect(result.current.destination).toBeNull();

      act(() => destinationChange?.({ point: POINT, by: 0 }));
      expect(result.current.destination).toEqual({ point: POINT, by: 0 });

      act(() => destinationChange?.(null));
      expect(result.current.destination).toBeNull();
    });

    it("keeps the same object when the database repeats itself", async () => {
      const { result } = await joined();
      act(() => destinationChange?.({ point: POINT, by: 0 }));
      const before = result.current.destination;

      act(() => destinationChange?.({ point: { ...POINT }, by: 0 }));

      expect(result.current.destination).toBe(before);
    });

    // The field is an addition to a session that works without it: a
    // deployment whose rules are older than its client must not lose the
    // session to a listener the rules turn away.
    it("leaves the session standing when the listener is refused", async () => {
      const { result } = await joined();
      act(() => destinationChange?.({ point: POINT, by: 0 }));

      act(() => destinationError?.(new Error("permission_denied")));

      expect(result.current.destination).toBeNull();
      expect(result.current.status).toBe("ready");
      expect(result.current.error).toBeNull();
    });

    it("stores a point under the slot this device holds", async () => {
      mockSession(
        { created: Date.now(), creatorUid: PARTNER_UID },
        { "0": PARTNER_UID, "1": PARTNER_UID_2 },
      );
      const { result } = renderHook(() => useLiveSession(TEST_UID));
      await act(async () => {
        await result.current.joinSession("ABC234", live());
      });
      expect(result.current.ownIndex).toBe(2);

      act(() => result.current.setDestination(POINT));

      expect(mockDestinationWrite).toHaveBeenCalledWith("ABC234", 2, POINT);
    });

    it("clears it for the session", async () => {
      const { result } = await joined();

      act(() => result.current.clearDestination());

      expect(mockDestinationClear).toHaveBeenCalledWith("ABC234");
    });

    it("carries on when the database refuses the write", async () => {
      mockDestinationWrite.mockResolvedValue({
        ok: false,
        error: { kind: "DENIED", detail: "permission_denied" },
      });
      const { result } = await joined();

      await act(async () => {
        result.current.setDestination(POINT);
        await Promise.resolve();
      });

      expect(result.current.status).toBe("ready");
      expect(result.current.error).toBeNull();
    });

    it("writes nothing before there is a session", () => {
      const { result } = renderHook(() => useLiveSession(TEST_UID));

      act(() => {
        result.current.setDestination(POINT);
        result.current.clearDestination();
      });

      expect(mockDestinationWrite).not.toHaveBeenCalled();
      expect(mockDestinationClear).not.toHaveBeenCalled();
    });

    it("stops following on cleanup", async () => {
      const { result } = await joined();

      act(() => result.current.cleanup());

      expect(mockDestinationUnsub).toHaveBeenCalledTimes(1);
    });

    it("reads and writes nothing when the feature is off", async () => {
      mockDestinationStore = null;
      const { result } = await joined();

      act(() => {
        result.current.setDestination(POINT);
        result.current.clearDestination();
      });

      expect(result.current.canStoreDestination).toBe(false);
      expect(mockDestinationWatch).not.toHaveBeenCalled();
      expect(mockDestinationWrite).not.toHaveBeenCalled();
      expect(mockDestinationClear).not.toHaveBeenCalled();
    });
  });
});
