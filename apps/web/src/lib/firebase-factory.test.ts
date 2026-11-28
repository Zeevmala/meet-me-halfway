import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as Sentry from "@sentry/react";
import {
  APP_CHECK_TIMEOUT_MS,
  RECAPTCHA_ENTERPRISE_URL,
  createFirebaseServices,
  parseEmulatorHost,
  primeAppCheck,
  readWebSocketHistory,
} from "./firebase-factory";
import type { AppConfig } from "./config";

// ── Mock firebase/app (stateful: getApps reflects prior initializeApp) ──
const apps: object[] = [];
const mockInitializeApp = vi.fn((config: unknown) => {
  const app = { config };
  apps.push(app);
  return app;
});

vi.mock("firebase/app", () => ({
  initializeApp: (config: unknown) => mockInitializeApp(config),
  getApps: () => apps,
}));

// ── Mock firebase/auth with sentinel persistence objects ──
const mockInitializeAuth = vi.fn();
const mockGetAuth = vi.fn();

vi.mock("firebase/auth", () => ({
  initializeAuth: (...args: unknown[]) => mockInitializeAuth(...args),
  getAuth: (...args: unknown[]) => mockGetAuth(...args),
  indexedDBLocalPersistence: { type: "indexedDB" },
  browserLocalPersistence: { type: "browserLocal" },
  inMemoryPersistence: { type: "inMemory" },
}));

// A spy, not a literal: the ordering test below compares when this ran
// against when WebSockets were forced.
const mockGetDatabase = vi.fn(() => ({ _db: true }));
const mockConnectDatabaseEmulator = vi.fn();
const mockForceWebSockets = vi.fn();
vi.mock("firebase/database", () => ({
  getDatabase: () => mockGetDatabase(),
  connectDatabaseEmulator: (...args: unknown[]) =>
    mockConnectDatabaseEmulator(...args),
  forceWebSockets: () => mockForceWebSockets(),
}));

const mockInitializeAppCheck = vi.fn();
const mockGetToken = vi.fn();
vi.mock("firebase/app-check", () => ({
  initializeAppCheck: (...args: unknown[]) => mockInitializeAppCheck(...args),
  getToken: (...args: unknown[]) => mockGetToken(...args),
  ReCaptchaEnterpriseProvider: class {
    siteKey: string;
    constructor(siteKey: string) {
      this.siteKey = siteKey;
    }
  },
}));

vi.mock("@sentry/react", () => ({
  setTag: vi.fn(),
  captureMessage: vi.fn(),
}));

/**
 * Config is an argument now, so these tests neither stub `import.meta.env` nor
 * reset the module registry between cases — the previous suite had to do both,
 * because construction happened in module-level state on first import.
 */
function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    mapboxToken: "pk.test",
    places: null,
    firebase: {
      apiKey: "key",
      authDomain: "test.firebaseapp.com",
      databaseURL: "https://test.firebaseio.com",
      projectId: "test",
      appId: undefined,
    },
    recaptchaSiteKey: null,
    sentryDsn: null,
    balancedMeeting: false,
    rtdbEmulatorHost: null,
    ...overrides,
  };
}

function withAppCheck(appId: string | undefined, siteKey: string | null) {
  return config({
    firebase: { ...config().firebase, appId },
    recaptchaSiteKey: siteKey,
  });
}

/** Fully configured App Check: a site key and an app id. */
const appChecked = () => withAppCheck("1:123:web:abc", "test-site-key");

/** The `<script>` the factory injected for reCAPTCHA. */
function recaptchaScript(): HTMLScriptElement {
  const script = document.head.querySelector<HTMLScriptElement>(
    `script[src="${RECAPTCHA_ENTERPRISE_URL}"]`,
  );
  if (script === null) throw new Error("no reCAPTCHA script was injected");
  return script;
}

/**
 * Put `grecaptcha.enterprise` on the page, as the script does when it runs.
 * `ready` calls back at once, unless `ready: false`: a script that ran but
 * whose `ready()` never called back.
 */
function defineRecaptcha({ ready = true }: { ready?: boolean } = {}) {
  Object.assign(window, {
    grecaptcha: {
      enterprise: {
        ready: (callback: () => void) => {
          if (ready) callback();
        },
      },
    },
  });
}

// jsdom fetches no scripts, so these play the network's part.
function scriptLoads(options?: { ready?: boolean }) {
  defineRecaptcha(options);
  recaptchaScript().dispatchEvent(new Event("load"));
}

function scriptFails() {
  recaptchaScript().dispatchEvent(new Event("error"));
}

beforeEach(() => {
  vi.clearAllMocks();
  apps.length = 0;
  mockInitializeAuth.mockImplementation(() => ({ kind: "auth-persistent" }));
  mockGetAuth.mockReturnValue({ kind: "auth-existing" });
  mockInitializeAppCheck.mockReturnValue({ kind: "app-check" });
  mockGetToken.mockResolvedValue({ token: "attestation-token" });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.head.querySelectorAll("script").forEach((script) => script.remove());
  Reflect.deleteProperty(window, "grecaptcha");
});

describe("createFirebaseServices", () => {
  it("initializes auth with the full persistence fallback chain", () => {
    const services = createFirebaseServices(config());

    expect(mockInitializeApp).toHaveBeenCalledTimes(1);
    expect(mockInitializeAuth).toHaveBeenCalledTimes(1);
    const [, options] = mockInitializeAuth.mock.calls[0];
    expect(options).toEqual({
      persistence: [
        { type: "indexedDB" },
        { type: "browserLocal" },
        { type: "inMemory" },
      ],
    });
    expect(services.auth).toEqual({ kind: "auth-persistent" });
  });

  it("passes the configured Firebase options through to initializeApp", () => {
    createFirebaseServices(withAppCheck("1:123:web:abc", null));

    expect(mockInitializeApp).toHaveBeenCalledWith({
      apiKey: "key",
      authDomain: "test.firebaseapp.com",
      databaseURL: "https://test.firebaseio.com",
      projectId: "test",
      appId: "1:123:web:abc",
    });
  });

  it("falls back to in-memory persistence when persistent init throws", () => {
    mockInitializeAuth
      .mockImplementationOnce(() => {
        throw new Error("SecurityError: storage access blocked");
      })
      .mockImplementationOnce(() => ({ kind: "auth-memory" }));

    const services = createFirebaseServices(config());

    expect(mockInitializeAuth).toHaveBeenCalledTimes(2);
    const [, options] = mockInitializeAuth.mock.calls[1];
    expect(options).toEqual({ persistence: { type: "inMemory" } });
    expect(services.auth).toEqual({ kind: "auth-memory" });
  });

  it("falls back to getAuth when both initializeAuth calls throw", () => {
    mockInitializeAuth.mockImplementation(() => {
      throw new Error("auth/already-initialized");
    });

    const services = createFirebaseServices(config());

    expect(mockGetAuth).toHaveBeenCalledTimes(1);
    expect(services.auth).toEqual({ kind: "auth-existing" });
  });

  it("reuses an already-initialized app rather than creating a second", () => {
    // Vite HMR re-evaluates modules; the SDK throws on a duplicate app.
    const first = createFirebaseServices(config());
    const second = createFirebaseServices(config());

    expect(mockInitializeApp).toHaveBeenCalledTimes(1);
    expect(second.app).toBe(first.app);
  });

  /**
   * App Check is registered only once reCAPTCHA is usable on the page.
   *
   * The SDK loads the script itself with an `onload` and no `onerror`, and
   * its `getToken` waits for the widget that `ready()` renders. Where the
   * script is blocked that wait never ends, and RTDB awaits it before it opens
   * its socket, so the device never connected. Here the factory loads the
   * script and registers App Check only when it is ready; otherwise App Check
   * does not exist, and nothing waits on it.
   */
  describe("App Check", () => {
    beforeEach(() => {
      // Each case below starts a deadline. Fake timers keep one that is left
      // pending from firing into a later case.
      vi.useFakeTimers();
    });

    it("is skipped, with no script, when no site key is configured", async () => {
      const services = createFirebaseServices(config());

      expect(document.head.querySelectorAll("script")).toHaveLength(0);
      await expect(services.appCheckReady).resolves.toEqual({
        ok: false,
        reason: "no-appcheck",
      });
      expect(mockInitializeAppCheck).not.toHaveBeenCalled();
    });

    it("is skipped when the site key is set but the app id is missing", async () => {
      // Attestation posts to /apps/{appId}/… and can only 400 without it, so
      // half-configured must mean off, not broken for every client.
      const services = createFirebaseServices(
        withAppCheck(undefined, "test-site-key"),
      );

      expect(document.head.querySelectorAll("script")).toHaveLength(0);
      await expect(services.appCheckReady).resolves.toEqual({
        ok: false,
        reason: "no-appcheck",
      });
      expect(mockInitializeAppCheck).not.toHaveBeenCalled();
    });

    it("returns every handle while the script is still loading", () => {
      // Nothing here waits on reCAPTCHA. The handles exist before App Check
      // does, which both SDKs support; what must not run before it — the
      // first connection, the sign-in — awaits `appCheckReady` instead.
      const services = createFirebaseServices(appChecked());

      expect(recaptchaScript().getAttribute("src")).toBe(
        RECAPTCHA_ENTERPRISE_URL,
      );
      expect(services.db).toEqual({ _db: true });
      expect(services.auth).toEqual({ kind: "auth-persistent" });
      expect(mockInitializeAppCheck).not.toHaveBeenCalled();
    });

    it("registers App Check once reCAPTCHA is ready, then primes it", async () => {
      const services = createFirebaseServices(appChecked());
      scriptLoads();

      await expect(services.appCheckReady).resolves.toEqual({
        ok: true,
        reason: "token",
        latencyMs: expect.any(Number),
      });
      expect(mockInitializeAppCheck).toHaveBeenCalledTimes(1);
      expect(mockInitializeAppCheck).toHaveBeenCalledWith(services.app, {
        provider: expect.objectContaining({ siteKey: "test-site-key" }),
        isTokenAutoRefreshEnabled: true,
      });
      expect(mockInitializeAppCheck.mock.invocationCallOrder[0]).toBeLessThan(
        mockGetToken.mock.invocationCallOrder[0],
      );
    });

    it("leaves App Check unregistered when the script is blocked", async () => {
      // The device this exists for: a content blocker, a DNS filter, an
      // in-app browser. Unregistered, RTDB connects without a token and Auth
      // sends none, so neither waits on a widget that will never render.
      const services = createFirebaseServices(appChecked());
      scriptFails();

      await expect(services.appCheckReady).resolves.toEqual({
        ok: false,
        reason: "blocked",
      });
      expect(mockInitializeAppCheck).not.toHaveBeenCalled();
      expect(mockGetToken).not.toHaveBeenCalled();
      expect(Sentry.setTag).toHaveBeenCalledWith("appcheck_outcome", "blocked");
    });

    it("gives up on a script that never answers, at the budget", async () => {
      // Neither `load` nor `error`: a request into a black hole.
      const services = createFirebaseServices(appChecked());
      let settled = false;
      void services.appCheckReady.then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(APP_CHECK_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(services.appCheckReady).resolves.toEqual({
        ok: false,
        reason: "blocked",
      });

      // Arriving late registers nothing: the app is already going without it.
      scriptLoads();
      await vi.advanceTimersByTimeAsync(0);
      expect(mockInitializeAppCheck).not.toHaveBeenCalled();
    });

    it("treats a script whose ready() never calls back as blocked", async () => {
      // `load` alone is not enough. The SDK's initialisation completes inside
      // `ready()`, so a script that ran without it hangs the SDK all the same.
      const services = createFirebaseServices(appChecked());
      scriptLoads({ ready: false });
      await vi.advanceTimersByTimeAsync(APP_CHECK_TIMEOUT_MS);

      await expect(services.appCheckReady).resolves.toEqual({
        ok: false,
        reason: "blocked",
      });
      expect(mockInitializeAppCheck).not.toHaveBeenCalled();
    });

    it("holds the script and the first token to one budget", async () => {
      // Ready at 4s leaves the token 1s, not a fresh 5s: what waits on this
      // waits the budget at most, whichever half of it was slow.
      mockGetToken.mockReturnValue(new Promise(() => {}));
      const services = createFirebaseServices(appChecked());

      await vi.advanceTimersByTimeAsync(4_000);
      scriptLoads();
      await vi.advanceTimersByTimeAsync(APP_CHECK_TIMEOUT_MS - 4_000);

      await expect(services.appCheckReady).resolves.toEqual({
        ok: false,
        reason: "timeout",
      });
      expect(mockInitializeAppCheck).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("reports error, and keeps the other handles, when registration throws", async () => {
      mockInitializeAppCheck.mockImplementation(() => {
        throw new Error("appCheck/already-initialized");
      });
      const services = createFirebaseServices(appChecked());
      scriptLoads();

      await expect(services.appCheckReady).resolves.toEqual({
        ok: false,
        reason: "error",
      });
      expect(services.db).toEqual({ _db: true });
      expect(services.auth).toEqual({ kind: "auth-persistent" });
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        "appcheck_init_failed",
        expect.anything(),
      );
    });

    it("loads no second script when reCAPTCHA is already on the page", async () => {
      // An earlier evaluation of the module, under HMR.
      defineRecaptcha();
      const services = createFirebaseServices(appChecked());

      expect(document.head.querySelectorAll("script")).toHaveLength(0);
      await expect(services.appCheckReady).resolves.toMatchObject({
        ok: true,
        reason: "token",
      });
      expect(mockInitializeAppCheck).toHaveBeenCalledTimes(1);
    });
  });

  it("never points the Database handle at an emulator unless configured", () => {
    createFirebaseServices(config());

    expect(mockConnectDatabaseEmulator).not.toHaveBeenCalled();
  });

  it("points the Database handle at the configured emulator", () => {
    const services = createFirebaseServices(
      config({ rtdbEmulatorHost: "127.0.0.1:9000" }),
    );

    expect(mockConnectDatabaseEmulator).toHaveBeenCalledWith(
      services.db,
      "127.0.0.1",
      9000,
    );
  });

  // The SDK's fallback, JSONP long-polling, is script the CSP refuses, and a
  // browser whose last socket died young is routed to it on every connection
  // after — never connecting, never upgrading, never clearing the flag that
  // put it there. Forced before the handle exists, so before any connection.
  it("forces WebSockets before it builds the Database handle", () => {
    createFirebaseServices(config());

    expect(mockForceWebSockets).toHaveBeenCalledTimes(1);
    expect(mockForceWebSockets.mock.invocationCallOrder[0]).toBeLessThan(
      mockGetDatabase.mock.invocationCallOrder[0],
    );
  });

  it("tags reports with the WebSocket history the SDK would have read", () => {
    window.localStorage.setItem("firebase:previous_websocket_failure", "true");
    try {
      createFirebaseServices(config());
    } finally {
      window.localStorage.removeItem("firebase:previous_websocket_failure");
    }

    expect(Sentry.setTag).toHaveBeenCalledWith(
      "rtdb_ws_history",
      "previously-failed",
    );
  });
});

describe("readWebSocketHistory", () => {
  const storageWith = (value: string | null) => () =>
    ({ getItem: () => value }) as unknown as Storage;

  it("reads a set flag as previously-failed", () => {
    expect(readWebSocketHistory(storageWith("true"))).toBe("previously-failed");
  });

  it("reads no flag as clean", () => {
    expect(readWebSocketHistory(storageWith(null))).toBe("clean");
  });

  // The SDK falls back to in-memory storage here and treats that as a failed
  // socket too, so this is the long-polling trap as well — just a different door.
  it("reports storage that throws as storage-blocked", () => {
    const blocked = () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    };
    expect(readWebSocketHistory(blocked)).toBe("storage-blocked");
  });
});

describe("parseEmulatorHost", () => {
  it("splits host and port", () => {
    expect(parseEmulatorHost("localhost:9000")).toEqual({
      host: "localhost",
      port: 9000,
    });
  });

  it.each(["127.0.0.1", ":9000", "127.0.0.1:", "127.0.0.1:abc"])(
    "rejects %j rather than guessing",
    (value) => {
      expect(() => parseEmulatorHost(value)).toThrow(/host:port/);
    },
  );
});

/**
 * The invariant every case here shares: **it never rejects.**
 *
 * Attestation sits in front of the sign-in and the first database read or
 * write, so a rejection would not merely lose a token — it would leave the app
 * never connecting at all. Degrade, never block.
 */
describe("primeAppCheck", () => {
  it("reports the token and how long it took", async () => {
    const outcome = await primeAppCheck({ kind: "app-check" } as never);

    expect(outcome.ok).toBe(true);
    expect(outcome.reason).toBe("token");
    if (outcome.ok) expect(outcome.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("measures the latency from when attestation started", async () => {
    // The script load is part of it, as it was when the SDK loaded the script
    // itself, so `appcheck_latency_ms` keeps meaning the same thing.
    const outcome = await primeAppCheck(
      { kind: "app-check" } as never,
      APP_CHECK_TIMEOUT_MS,
      Date.now() - 1_200,
    );

    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.latencyMs).toBeGreaterThanOrEqual(1_200);
  });

  it("reports error rather than rejecting when the token request fails", async () => {
    // A refused exchange or a reCAPTCHA error callback. A blocked script never
    // gets here: it leaves App Check unregistered (see "App Check" above), and
    // with the SDK's own loader it surfaced as a hang, never as a rejection.
    mockGetToken.mockRejectedValue(new Error("AppCheck: ReCAPTCHA error."));

    await expect(
      primeAppCheck({ kind: "app-check" } as never),
    ).resolves.toEqual({ ok: false, reason: "error" });
  });

  it("gives up at the budget when the token never arrives", async () => {
    vi.useFakeTimers();
    // A hang, not a rejection. With reCAPTCHA ready this is the residual:
    // `execute()` and the token exchange have no bound of their own.
    mockGetToken.mockReturnValue(new Promise(() => {}));

    const pending = primeAppCheck({ kind: "app-check" } as never);
    await vi.advanceTimersByTimeAsync(APP_CHECK_TIMEOUT_MS);

    await expect(pending).resolves.toEqual({ ok: false, reason: "timeout" });
    vi.useRealTimers();
  });

  it("does not fire the timeout once a token has arrived", async () => {
    vi.useFakeTimers();

    const outcome = await primeAppCheck({ kind: "app-check" } as never);
    // Past the budget: a live timer here would mean a dangling handle, and in
    // a shorter-lived context an unhandled resolve after teardown.
    await vi.advanceTimersByTimeAsync(APP_CHECK_TIMEOUT_MS * 2);

    expect(outcome.reason).toBe("token");
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});
