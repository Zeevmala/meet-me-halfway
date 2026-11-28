/**
 * Firebase services as a factory, not a module singleton.
 *
 * `hooks/useFirebase.ts` previously held `authInstance` and `appCheckInstance`
 * as module-level mutable state and performed App Check initialisation as a
 * side effect of a getter — the exact pattern `graph/runtime.ts` rejects in its
 * own header, and the reason every hook that touches Firebase can only be
 * tested by mocking `firebase/database` at the module level.
 *
 * Singleton-ness now comes from *being called once*, at the composition root,
 * rather than from hidden state here. Firebase's own `getApps()` guard remains
 * because Vite HMR re-evaluates modules and the SDK throws on a duplicate app.
 */
import { initializeApp, getApps, type FirebaseApp } from "firebase/app";
import {
  getToken,
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
  type AppCheck,
} from "firebase/app-check";
import {
  browserLocalPersistence,
  getAuth,
  indexedDBLocalPersistence,
  initializeAuth,
  inMemoryPersistence,
  type Auth,
} from "firebase/auth";
import {
  connectDatabaseEmulator,
  forceWebSockets,
  getDatabase,
  type Database,
} from "firebase/database";
import * as Sentry from "@sentry/react";
import type { AppConfig } from "./config";

/**
 * How the first attestation attempt of this page load ended.
 *
 * Carried as a value rather than a boolean because the failure modes need
 * different responses and the Firebase console cannot tell them apart:
 * `blocked` means the reCAPTCHA script never became usable here — refused,
 * failed, or not ready within the budget — so App Check was never registered
 * and nothing waits on it; `timeout` means App Check is running but its first
 * token was slower than the budget; `error` means it is running and the token
 * request failed, or it could not be registered; and `no-appcheck` means we
 * never configured it. A verified-request percentage alone leaves you guessing
 * between them, which is how 89% unverified went undiagnosed.
 */
export type AttestationOutcome =
  | { readonly ok: true; readonly reason: "token"; readonly latencyMs: number }
  | {
      readonly ok: false;
      readonly reason: "no-appcheck" | "blocked" | "timeout" | "error";
    };

/**
 * How long attestation may take — the reCAPTCHA script and the first token
 * together — before the app stops waiting for it.
 *
 * What waits is the anonymous sign-in and the session handshake's first
 * database read or write. Where reCAPTCHA works, both waited for the same
 * token before, inside the SDKs and without a bound. Where its script is
 * refused, the `error` event settles this at once, and only a request that
 * never answers costs the whole budget. So the budget trades attestation
 * coverage on slow networks against how long such a device stalls, not
 * against first paint.
 */
export const APP_CHECK_TIMEOUT_MS = 5_000;

export interface FirebaseServices {
  readonly app: FirebaseApp;
  readonly db: Database;
  readonly auth: Auth;
  /**
   * Settles when the first attestation attempt finishes — within
   * `APP_CHECK_TIMEOUT_MS` on every path — and **never rejects**.
   *
   * Anything that would open the RTDB connection awaits this first. RTDB sends
   * the App Check token when it establishes its socket, so a socket opened
   * before the first token exists is unattested for its lifetime — which is
   * what put 89% of requests in the unverified column while attestation itself
   * was working fine. The anonymous sign-in awaits it too: App Check is
   * registered only once reCAPTCHA is ready, and Auth looks it up per request,
   * so a sign-up sent before then carries no token.
   */
  readonly appCheckReady: Promise<AttestationOutcome>;
}

function createApp(config: AppConfig): FirebaseApp {
  const existing = getApps()[0];
  if (existing !== undefined) return existing;
  return initializeApp({
    apiKey: config.firebase.apiKey,
    authDomain: config.firebase.authDomain,
    databaseURL: config.firebase.databaseURL,
    projectId: config.firebase.projectId,
    appId: config.firebase.appId,
  });
}

/**
 * The site key, when App Check is fully configured.
 *
 * App Check needs **both** the reCAPTCHA site key and the Firebase appId —
 * attestation can only 400 without the app resource, so running with one of
 * the two produces a failure on every client rather than a degraded mode.
 */
function appCheckSiteKey(config: AppConfig): string | null {
  const siteKey = config.recaptchaSiteKey;
  if (siteKey === null) return null;

  if (config.firebase.appId === undefined) {
    console.warn(
      "[firebase] VITE_RECAPTCHA_SITE_KEY is set but VITE_FIREBASE_APP_ID is missing — App Check disabled.",
    );
    return null;
  }
  return siteKey;
}

/**
 * reCAPTCHA Enterprise exactly as the SDK's own loader requests it.
 * `render=explicit` because the SDK renders its own invisible widget.
 */
export const RECAPTCHA_ENTERPRISE_URL =
  "https://www.google.com/recaptcha/enterprise.js?render=explicit";

/** The part of the global the script defines that is ours to call. */
interface RecaptchaEnterpriseGlobal {
  readonly grecaptcha?: {
    readonly enterprise?: { ready(callback: () => void): void };
  };
}

function recaptchaEnterprise() {
  return (window as Window & RecaptchaEnterpriseGlobal).grecaptcha?.enterprise;
}

/** How loading reCAPTCHA ended: usable, refused or failed, or not in time. */
type ScriptOutcome = "ready" | "error" | "timeout";

/**
 * Load reCAPTCHA Enterprise ourselves, with the failure path the SDK's own
 * loader does not have. Resolves on every path and never rejects.
 *
 * The SDK's `loadReCAPTCHAEnterpriseScript` sets `onload` and nothing else, and
 * the promise its `getToken` awaits resolves inside `grecaptcha.enterprise
 * .ready()`. A script that is refused (content blocker, DNS filter, in-app
 * browser) or never answers leaves that promise pending for good, and both
 * SDKs wait on it with no bound of their own that helps: RTDB before it opens
 * its socket, forever; Auth before each request, until its 30s network timeout
 * fails the request. The device never got past "Connecting…".
 *
 * So the same script is loaded here first, and ready means what the SDK would
 * have waited for: `ready()` has called back, not merely `load` — the SDK's
 * initialisation completes inside that callback, so that is the one that must
 * arrive in time. With `grecaptcha.enterprise` on the page, the SDK skips its
 * own loader and renders straight away.
 */
function loadRecaptchaEnterprise(): Promise<"ready" | "error"> {
  return new Promise((resolve) => {
    const whenLoaded = () => {
      try {
        const enterprise = recaptchaEnterprise();
        if (enterprise === undefined) resolve("error");
        else enterprise.ready(() => resolve("ready"));
      } catch {
        resolve("error");
      }
    };

    try {
      // Already on the page (an earlier evaluation of this module, under HMR):
      // nothing to load, but `ready` still decides.
      if (recaptchaEnterprise() !== undefined) {
        whenLoaded();
        return;
      }
      const script = document.createElement("script");
      script.src = RECAPTCHA_ENTERPRISE_URL;
      script.addEventListener("load", whenLoaded, { once: true });
      script.addEventListener("error", () => resolve("error"), { once: true });
      document.head.appendChild(script);
    } catch {
      resolve("error");
    }
  });
}

/**
 * `promise`, or `fallback` once `ms` have passed — whichever comes first. The
 * timer is cleared either way, so a settled race leaves nothing pending.
 */
function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
  fallback: T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/** Register App Check on the app. Called only once reCAPTCHA is ready. */
function registerAppCheck(app: FirebaseApp, siteKey: string): AppCheck | null {
  try {
    return initializeAppCheck(app, {
      provider: new ReCaptchaEnterpriseProvider(siteKey),
      isTokenAutoRefreshEnabled: true,
    });
  } catch (err) {
    // `already-initialized` with different options, say. Not a blocked script:
    // that never gets this far, and never threw here either — the SDK's loader
    // cannot fail, it only waits.
    console.warn("[firebase] App Check init failed:", err);
    Sentry.captureMessage("appcheck_init_failed", {
      level: "warning",
      extra: { error: err instanceof Error ? err.message : String(err) },
    });
    return null;
  }
}

/**
 * Decide whether App Check can run on this device, register it if it can, and
 * report how the first attestation went. Resolves on every path and never
 * rejects: a blocked or slow reCAPTCHA must degrade to unattested traffic,
 * never to an unhandled rejection or a hung app — the same posture the auth
 * persistence chain takes below.
 *
 * Deliberately fire-and-forget rather than awaited by `createServices`: the
 * script and the token overlap module loading, i18n init, React's first render
 * and the geolocation prompt, so attestation costs no first paint.
 *
 * Registration waits for reCAPTCHA, so the Auth and Database handles exist
 * before App Check does. Both SDKs are built for that: RTDB's token provider
 * subscribes to a later registration, and Auth looks App Check up per request.
 * What has to come after registration is a connection or a sign-in, and both
 * await the promise this returns.
 *
 * One deadline covers the script and the first token, so this settles within
 * `APP_CHECK_TIMEOUT_MS`, and the latency is measured from the start, as it was
 * when the SDK loaded the script itself. Once registered, three waits still
 * have no bound: `grecaptcha.enterprise.execute()`, the token exchange request,
 * and App Check's IndexedDB read of a cached token (which every `getToken`
 * awaits, and which WebKit's IndexedDB has been known to leave hanging). A hang
 * in any of them still holds RTDB's connection, and Auth's requests for 30s.
 */
async function attest(
  app: FirebaseApp,
  config: AppConfig,
): Promise<AttestationOutcome> {
  const siteKey = appCheckSiteKey(config);
  if (siteKey === null) return report({ ok: false, reason: "no-appcheck" });

  const startedAt = Date.now();
  const script = await withDeadline<ScriptOutcome>(
    loadRecaptchaEnterprise(),
    APP_CHECK_TIMEOUT_MS,
    "timeout",
  );
  if (script !== "ready") {
    // Not registered at all, rather than registered and failing: an App Check
    // that exists is one both SDKs wait on. Unregistered, RTDB connects with
    // no token and Auth sends none. A script that arrives after the deadline
    // registers nothing in this page load.
    console.warn(
      script === "error"
        ? "[firebase] reCAPTCHA Enterprise was blocked — App Check is off for this page load."
        : `[firebase] reCAPTCHA Enterprise was not ready within ${APP_CHECK_TIMEOUT_MS}ms — App Check is off for this page load.`,
    );
    return report({ ok: false, reason: "blocked" });
  }

  const appCheck = registerAppCheck(app, siteKey);
  if (appCheck === null) return report({ ok: false, reason: "error" });
  return primeAppCheck(
    appCheck,
    Math.max(0, startedAt + APP_CHECK_TIMEOUT_MS - Date.now()),
    startedAt,
  );
}

/**
 * Fetch the first token and report how it went, within `timeoutMs`.
 *
 * Resolves rather than rejects on every path: a refused token request is
 * `error`, and a token that does not arrive in time is `timeout`.
 */
export function primeAppCheck(
  appCheck: AppCheck,
  timeoutMs: number = APP_CHECK_TIMEOUT_MS,
  startedAt: number = Date.now(),
): Promise<AttestationOutcome> {
  const attested = getToken(appCheck, /* forceRefresh */ false).then(
    (): AttestationOutcome => ({
      ok: true,
      reason: "token",
      latencyMs: Date.now() - startedAt,
    }),
    (err): AttestationOutcome => {
      console.warn("[firebase] App Check token fetch failed:", err);
      return { ok: false, reason: "error" };
    },
  );

  return withDeadline<AttestationOutcome>(attested, timeoutMs, {
    ok: false,
    reason: "timeout",
  }).then(report);
}

/**
 * Tag the session with the outcome so the residual is attributable.
 *
 * Session-scoped fact, hence a global tag: paired with the `inAppBrowser` tag
 * the session reports, it separates "reCAPTCHA is slow on this network" from
 * "reCAPTCHA is blocked on this device". Neither is visible in the console's
 * verified/unverified split.
 */
function report(outcome: AttestationOutcome): AttestationOutcome {
  Sentry.setTag("appcheck_outcome", outcome.reason);
  if (outcome.ok) {
    Sentry.setTag("appcheck_latency_ms", String(outcome.latencyMs));
  }
  return outcome;
}

/**
 * Auth with an explicit persistence fallback chain. The SDK probes each layer
 * and skips unavailable ones, so strict-privacy browsers that block IndexedDB
 * and localStorage degrade to in-memory auth instead of failing sign-in.
 *
 * Tradeoff, unchanged: under in-memory persistence a reload mints a new
 * anonymous UID and consumes a fresh write-once `participantUids` slot.
 */
function createAuth(app: FirebaseApp): Auth {
  try {
    return initializeAuth(app, {
      // No popupRedirectResolver — anonymous auth only.
      persistence: [
        indexedDBLocalPersistence,
        browserLocalPersistence,
        inMemoryPersistence,
      ],
    });
  } catch (err) {
    // Defense in depth for browsers where storage access throws synchronously.
    console.warn("[firebase] persistent auth init failed:", err);
    try {
      const auth = initializeAuth(app, { persistence: inMemoryPersistence });
      Sentry.setTag("auth_persistence", "memory");
      Sentry.captureMessage("auth_memory_persistence_fallback", {
        level: "warning",
        extra: { error: err instanceof Error ? err.message : String(err) },
      });
      return auth;
    } catch {
      // auth/already-initialized (e.g. Vite HMR re-eval) — reuse it.
      return getAuth(app);
    }
  }
}

/**
 * Split `host:port`. Throws rather than guessing a default port, so a
 * misconfigured e2e build fails at startup instead of as a connection that
 * never opens.
 */
export function parseEmulatorHost(value: string): {
  host: string;
  port: number;
} {
  const separator = value.lastIndexOf(":");
  const host = value.slice(0, separator);
  const port = Number(value.slice(separator + 1));
  if (separator <= 0 || !Number.isInteger(port) || port <= 0) {
    throw new Error(
      `VITE_RTDB_EMULATOR_HOST must be host:port, got "${value}"`,
    );
  }
  return { host, port };
}

/**
 * What the Realtime Database SDK would read on this device when it picks a
 * transport: the flag it leaves in localStorage when a WebSocket closes before
 * it was proven healthy, or storage that throws, which it treats the same.
 *
 * Reported, not acted on — `forceWebSockets` below makes it moot. It is there
 * so the field can say how many devices the long-polling trap would have held.
 */
export type WebSocketHistory =
  "clean" | "previously-failed" | "storage-blocked";

/** The SDK's storage prefix plus the flag's name, as `WebSocketConnection` writes it. */
const WEBSOCKET_FAILURE_KEY = "firebase:previous_websocket_failure";

export function readWebSocketHistory(
  storage: () => Storage = () => window.localStorage,
): WebSocketHistory {
  try {
    return storage().getItem(WEBSOCKET_FAILURE_KEY) === "true"
      ? "previously-failed"
      : "clean";
  } catch {
    // Safari with all cookies blocked throws on the localStorage accessor.
    return "storage-blocked";
  }
}

/**
 * The Database handle, pointed at the emulator when the e2e build asks for it.
 * `connectDatabaseEmulator` must run before the first `ref()` starts the
 * connection, which is why it lives here and nowhere downstream.
 *
 * WebSockets only. The SDK's other transport is long-polling over JSONP —
 * `<script src="https://<ns>.firebaseio.com/.lp?…">` — and our CSP's
 * `script-src` refuses it, so in this app it can never connect. The SDK picks
 * it more often than it looks: every WebSocket it opens first sets
 * `firebase:previous_websocket_failure`, which only a socket that has answered
 * twice clears, and while the flag is set (or storage throws) every connection
 * starts with long-polling. Long-polling upgrades to a WebSocket only once it
 * has connected, so under our CSP it never upgrades and the flag never clears.
 * One socket that died young — iOS closes a backgrounded page's sockets, say
 * while its user is in WhatsApp sharing the link — left that browser
 * permanently "offline": its creates and joins pending forever, and every link
 * it handed out naming a session that was never written.
 *
 * Admitting the fallback instead would mean running script from
 * *.firebaseio.com in our origin. A network that blocks WebSockets loses
 * nothing: the CSP already denied it the fallback.
 */
function createDatabase(app: FirebaseApp, config: AppConfig): Database {
  Sentry.setTag("rtdb_ws_history", readWebSocketHistory());
  // A process-wide switch, and it must precede the first connection, which the
  // composition root guarantees: nothing has a Database handle yet.
  forceWebSockets();
  const db = getDatabase(app);
  if (config.rtdbEmulatorHost !== null) {
    const { host, port } = parseEmulatorHost(config.rtdbEmulatorHost);
    connectDatabaseEmulator(db, host, port);
  }
  return db;
}

export function createFirebaseServices(config: AppConfig): FirebaseServices {
  const app = createApp(config);

  // First, so the reCAPTCHA request overlaps everything after it. App Check
  // itself is registered later, once reCAPTCHA is ready, so the handles below
  // exist before it does — which both SDKs support (see `attest`). The order
  // that matters is that nothing connects or signs in before `appCheckReady`.
  const appCheckReady = attest(app, config);

  return {
    app,
    appCheckReady,
    db: createDatabase(app, config),
    auth: createAuth(app),
  };
}
