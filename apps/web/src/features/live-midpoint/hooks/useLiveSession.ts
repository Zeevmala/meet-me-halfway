import { useCallback, useEffect, useRef, useState } from "react";
import {
  onValue,
  ref,
  set,
  get,
  serverTimestamp,
  update,
} from "firebase/database";
import type { Database } from "firebase/database";
import type { Unsubscribe } from "firebase/database";
import * as Sentry from "@sentry/react";
import { useFirebase } from "../../../hooks/useFirebase";
import { useServices } from "../../../components/ServicesProvider";
import { generateCode, isValidCode } from "../lib/session-code";
import {
  getOrCreateDisplayName,
  sanitizeName,
  saveDisplayName,
} from "../lib/display-name";
import type { LatLng } from "../lib/geo-math";
import type { ParticipantIndex } from "../lib/participant-config";
import type { StoredDestination } from "../lib/destination-rtdb";
import { describeResourceError } from "../../../core/dag/errors";
import type { SessionStatus } from "../graph/types";
import { ok, err } from "../../../core/dag/result";
import type { Result } from "../../../core/dag/result";
import { backoffDelayMs } from "../../../core/dag/backoff";
import { MAX_PARTICIPANTS } from "../lib/participant-config";
import { classifyJoinError, describeError } from "../lib/error-classification";
import { detectInAppBrowser } from "../lib/in-app-browser";

/** Typed error codes — avoids fragile string matching in the UI layer. */
export type SessionErrorCode =
  /** The link's code is not one the app could have generated. */
  | "INVALID_CODE"
  | "SESSION_NOT_FOUND"
  | "SESSION_FULL"
  | "SESSION_EXPIRED"
  | "CREATE_FAILED"
  | "JOIN_FAILED"
  | "JOIN_PERMISSION_DENIED"
  | "JOIN_NETWORK_ERROR"
  | "CONNECTION_ERROR";

interface ParticipantData {
  uid: string;
  lat: number;
  lng: number;
  accuracy: number;
  ts: number;
  name?: string;
  mlat?: number;
  mlng?: number;
}

/** A snapshot is untrusted input: the rules bound these, and so does this. */
function isCoordinate(value: unknown, limit: number): value is number {
  return typeof value === "number" && Math.abs(value) <= limit;
}

/**
 * Info about another participant in the session.
 *
 * No `stale` flag: staleness is `now - lastSeen > threshold`, derived by the
 * graph's `liveness` node. Computing it here meant it could only change when
 * something pushed, which is why it needed a polling interval.
 */
export interface ParticipantInfo {
  uid: string;
  position: LatLng;
  accuracy: number;
  lastSeen: number;
  index: ParticipantIndex;
  name: string | null;
  /** The meeting point they published for the session, if any. */
  meet: LatLng | null;
}

/**
 * Someone this device has seen in the session whose position is no longer
 * published: they switched apps, locked the phone, lost signal or closed the
 * page. The database deletes a position the moment its connection drops, so
 * all that is kept is what tells them apart — a slot and a name, never where
 * they were.
 *
 * Known only to a device that saw them: after a reload the list starts empty.
 * Slot claims would say who ever joined, but they are never released, so a
 * tab that reloaded under a new anonymous id would stand there as a second
 * person, away for good.
 */
export interface AwayParticipant {
  index: ParticipantIndex;
  name: string | null;
}

/** Why a session handshake failed, and what the raw error said. */
export interface SessionFailure {
  readonly code: SessionErrorCode;
  readonly details: string | null;
}

export interface LiveSessionState {
  /**
   * Lifecycle only. The phase the UI renders is derived by the graph from
   * this plus the roster and liveness — see `derivePhase`.
   */
  status: SessionStatus;
  code: string | null;
  /** Session creator's uid — the anchor for stable slot allocation. */
  creatorUid: string | null;
  ownIndex: ParticipantIndex | null;
  ownName: string;
  participants: ParticipantInfo[];
  /** Seen earlier, not publishing now. Ascending by slot. */
  away: AwayParticipant[];
  /**
   * The destination stored for the session, if any — `null` too when the
   * feature is off (`Services.destination`).
   */
  destination: StoredDestination | null;
  /** Whether this session can store one at all. */
  canStoreDestination: boolean;
  error: SessionErrorCode | null;
  /** Raw underlying error description — shown in the UI "Details" expander
   * and useful when users report a failure. */
  errorDetails: string | null;
  /**
   * Both return a Result rather than throwing.
   *
   * They used to throw, and the page called them from an effect with no
   * `.catch()` — so every failed join produced an unhandled rejection and a
   * duplicate Sentry event on top of the one raised deliberately. `Result` is
   * also what the rest of the codebase uses for fallible work.
   *
   * The signal cancels the retry loop: an unmount mid-join previously left a
   * three-attempt backoff running against a dead component.
   */
  createSession: (
    signal: AbortSignal,
  ) => Promise<Result<string, SessionFailure>>;
  joinSession: (
    code: string,
    signal: AbortSignal,
  ) => Promise<Result<string, SessionFailure>>;
  setOwnName: (name: string) => void;
  /**
   * Store where the session is going, for everyone in it. Fire-and-forget: a
   * refusal is reported and the session carries on as it would without one.
   */
  setDestination: (point: LatLng) => void;
  /** Clear it: the meeting point follows people's positions again. */
  clearDestination: () => void;
  /** Remove own presence, keep listening. */
  withdraw: () => void;
  cleanup: () => void;
}

// Note: TTL is only enforced on join. A creator with the page open
// beyond 24h will continue operating — acceptable for MVP since RTDB
// security rules can enforce server-side TTL in a future iteration.
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Fresh codes a create tries before giving up. `created` is write-once, so
 * the rules refuse it under a code that is already taken — and since sessions
 * are never deleted, every code ever used stays taken.
 */
const MAX_CODE_ATTEMPTS = 3;

// Retry transient Firebase failures with exponential backoff (1s, 2s)
// before surfacing the error. Most flake on iOS Safari resolves within
// ~3s; this means users rarely see the error screen at all.
async function withRetry<T>(
  fn: () => Promise<T>,
  signal: AbortSignal,
  attempts = 3,
  isRetryable: (err: unknown) => boolean = () => true,
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1 && isRetryable(err)) {
        await sleep(backoffDelayMs(i, { baseMs: 1000 }), signal);
      } else {
        break;
      }
    }
  }
  throw lastErr;
}

/** Abortable delay, so a teardown does not have to wait out the backoff. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(id);
      resolve();
    };
    const id = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Permission errors won't recover via retry — bail immediately. */
function isTransientError(err: unknown): boolean {
  return classifyJoinError(err) !== "JOIN_PERMISSION_DENIED";
}

/**
 * Build Sentry context for a session-flow failure.
 *
 * `hasAppCheck` now reports whether attestation is actually *running*, not
 * merely whether a site key was configured. The two diverge exactly when it
 * matters — a blocked reCAPTCHA script in an in-app browser leaves the key set
 * and App Check off — which is the case these reports exist to diagnose.
 */
function sessionContext(code: string | null, hasAppCheck: boolean) {
  return {
    session: {
      // Don't ship the full code — keep PII low. The first 2 chars are
      // enough to correlate with our own debug reports.
      codePrefix: code ? code.slice(0, 2) : null,
      online: typeof navigator !== "undefined" ? navigator.onLine : null,
      inAppBrowser: detectInAppBrowser(),
      hasAppCheck,
    },
  };
}

/**
 * Whether this connection may read anything at all — the question a denied
 * session read leaves open.
 *
 * The rules deny reads of a missing or expired session on purpose: it keeps
 * the code space opaque. So that denial normally means exactly "no such
 * session". But the same denial comes back when it is the device being turned
 * away — no auth token on the socket, or App Check enforcement refusing an
 * unattested client — and "Session not found" then sent people off for a new
 * link that would fail the same way, while nothing reached Sentry. `probe`
 * holds nothing and any signed-in client may read it, so it answers for the
 * device and never for a session.
 */
async function canReadAtAll(db: Database): Promise<boolean> {
  try {
    await get(ref(db, "probe"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Who has been seen and is not publishing now, reusing `previous` when the
 * answer has not changed: this runs on every heartbeat of every participant,
 * and a fresh array each time would re-render the card and the badge for it.
 */
function awayFrom(
  seen: ReadonlyMap<ParticipantIndex, string | null>,
  present: readonly ParticipantInfo[],
  previous: AwayParticipant[],
): AwayParticipant[] {
  const here = new Set(present.map((participant) => participant.index));
  const next: AwayParticipant[] = [];
  for (const [index, name] of seen) {
    if (!here.has(index)) next.push({ index, name });
  }
  next.sort((a, b) => a.index - b.index);
  const unchanged =
    next.length === previous.length &&
    next.every(
      (entry, i) =>
        entry.index === previous[i]?.index && entry.name === previous[i]?.name,
    );
  return unchanged ? previous : next;
}

function sameDestination(
  a: StoredDestination | null,
  b: StoredDestination | null,
): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.by === b.by && a.point.lat === b.point.lat && a.point.lng === b.point.lng
  );
}

/** `sessions/{code}/slots` as RTDB stores it: slot key → holder uid. */
type SlotMap = Partial<Record<string, string>>;

/**
 * Claim a slot, letting the database arbitrate.
 *
 * The write-once rule *is* the arbitration: two clients racing for the same
 * index are serialised by the server, and the loser's `set` is rejected with
 * permission_denied. So there is no transaction and no client-side registry —
 * we simply try the free indices in order and re-read on a rejection.
 *
 * Slot 0 is the creator's: the rule additionally requires the value to equal
 * `creatorUid`, which makes "the creator is green" a server invariant rather
 * than a convention every client has to honour.
 *
 * A rejection is only evidence of a lost race if the index is *held* once the
 * dust settles. This used to be assumed rather than checked, and the assumption
 * silently inverted the meaning of the return value: when the deployed rules
 * did not match the deployed client — the 2026-09-11 outage — every `set` was
 * denied structurally, the loop burned its attempts against an index nobody
 * held, and `null` was reported to the user as "session is full" about a
 * session with nobody in it. So we re-read the index we were refused and only
 * treat it as a lost race if somebody is actually in it; anything else is a
 * real error and is rethrown for `withRetry` to classify.
 *
 * @returns the claimed slot, or `null` when all five are genuinely held.
 * @throws if a claim is refused for any reason other than losing the race.
 */
async function claimSlot(
  db: Database,
  sessionCode: string,
  uid: string,
  isCreator: boolean,
): Promise<ParticipantIndex | null> {
  const slotsRef = ref(db, `sessions/${sessionCode}/slots`);
  const candidates: ParticipantIndex[] = isCreator
    ? [0]
    : [1, 2, 3, 4].map((i) => i as ParticipantIndex);

  // At most one attempt per slot: a rejection we accept is one we have proven
  // left the index occupied, so the loop strictly makes progress.
  for (let attempt = 0; attempt < MAX_PARTICIPANTS; attempt++) {
    const snap = await get(slotsRef);
    const slots = (snap.val() ?? {}) as SlotMap;

    // Idempotent rejoin: we may already hold one from a previous mount.
    for (const [key, holder] of Object.entries(slots)) {
      if (holder === uid) return Number(key) as ParticipantIndex;
    }

    const free = candidates.find((slot) => slots[String(slot)] === undefined);
    if (free === undefined) return null;

    const slotRef = ref(db, `sessions/${sessionCode}/slots/${free}`);
    try {
      await set(slotRef, uid);
      return free;
    } catch (refused) {
      // Re-read the one index rather than the whole map: this is the narrowest
      // question we can ask, and it is the question that distinguishes the two
      // causes. A read denial here propagates, which is correct — it means we
      // cannot see the session at all.
      const holder = (await get(slotRef)).val() as string | null;
      if (holder === uid) return free; // write landed, ack lost
      if (holder === null) throw refused; // nobody took it: not a race
      // Somebody holds it — a genuine lost race. Try the next free index.
    }
  }
  return null;
}

/**
 * Manages a live session backed by Firebase RTDB.
 *
 * RTDB schema:
 *   sessions/{code}/created        — timestamp
 *   sessions/{code}/creatorUid     — uid of session creator (write-once)
 *   sessions/{code}/slots/{0..4}   — uid (write-once; exactly five keys exist)
 *   sessions/{code}/participants/{slot} — { uid, lat, lng, accuracy, ts, name }
 *
 * The five fixed slot keys are what enforces MAX_PARTICIPANTS. The rules
 * reject any key outside 0..4 and any write to an occupied one, so the cap is
 * a property of the schema rather than a client-side check that a modified
 * client could simply skip.
 *
 * @param uid  Firebase Anonymous Auth uid (from useAuth)
 */
export function useLiveSession(uid: string): LiveSessionState {
  const { db, appCheck, appCheckReady } = useFirebase();
  const { presence, destination: destinationStore } = useServices();

  const [status, setStatus] = useState<SessionStatus>("idle");
  const [code, setCode] = useState<string | null>(null);
  const [creatorUid, setCreatorUid] = useState<string | null>(null);
  const [ownIndex, setOwnIndex] = useState<ParticipantIndex | null>(null);
  const [participants, setParticipants] = useState<ParticipantInfo[]>([]);
  const [away, setAway] = useState<AwayParticipant[]>([]);
  const [destination, setDestinationState] = useState<StoredDestination | null>(
    null,
  );
  const [error, setError] = useState<SessionErrorCode | null>(null);
  const [errorDetails, setErrorDetails] = useState<string | null>(null);
  const [ownName, setOwnNameState] = useState<string>(() =>
    getOrCreateDisplayName(),
  );

  const unsubRef = useRef<Unsubscribe | null>(null);
  const destinationUnsubRef = useRef<(() => void) | null>(null);
  // Everyone seen publishing in this session, slot → the name they last
  // carried. What `away` is worked out from; see `AwayParticipant`.
  const seenRef = useRef(new Map<ParticipantIndex, string | null>());
  const codeRef = useRef<string | null>(null);
  const creatorUidRef = useRef<string | null>(null);
  // The slot we hold, kept in a ref so cleanup can remove the right node
  // after the component has stopped rendering.
  const ownSlotRef = useRef<ParticipantIndex | null>(null);

  // Keep code ref in sync with state for cleanup
  useEffect(() => {
    codeRef.current = code;
  }, [code]);

  /** Listen for all participant updates. */
  const listenForParticipants = useCallback(
    (sessionCode: string) => {
      const participantsRef = ref(db, `sessions/${sessionCode}/participants`);

      unsubRef.current = onValue(
        participantsRef,
        (snap) => {
          const data = snap.val() as Record<string, ParticipantData> | null;
          if (!data) {
            setParticipants([]);
            setAway((previous) => awayFrom(seenRef.current, [], previous));
            return;
          }

          // Keyed by slot now, so there is no allocation to do here at all:
          // the key *is* the index, arbitrated by the database when the slot
          // was claimed. The registry this replaces derived an index from
          // whatever snapshot each client happened to hold.
          const others: ParticipantInfo[] = [];
          for (const [slotKey, participant] of Object.entries(data)) {
            if (participant.uid === uid) continue;
            const slot = Number(slotKey);
            // The rules cannot produce a key outside 0..4, but a snapshot is
            // still untrusted input to this process.
            if (
              !Number.isInteger(slot) ||
              slot < 0 ||
              slot >= MAX_PARTICIPANTS
            ) {
              continue;
            }
            others.push({
              uid: participant.uid,
              position: { lat: participant.lat, lng: participant.lng },
              accuracy: participant.accuracy,
              lastSeen: participant.ts,
              index: slot as ParticipantIndex,
              name: sanitizeName(participant.name),
              meet:
                isCoordinate(participant.mlat, 90) &&
                isCoordinate(participant.mlng, 180)
                  ? { lat: participant.mlat, lng: participant.mlng }
                  : null,
            });
          }

          others.sort((a, b) => a.index - b.index);
          // Whether this means waiting, connected or some_stale is the graph's
          // to decide. Six `setPhase` call sites used to answer it here, one of
          // them from inside a `setParticipants` updater — where React requires
          // purity and StrictMode double-invokes.
          setParticipants(others);
          for (const other of others) {
            seenRef.current.set(other.index, other.name);
          }
          setAway((previous) => awayFrom(seenRef.current, others, previous));
        },
        (err) => {
          console.error("[session] participants listener error:", err);
          Sentry.captureException(err, {
            tags: { phase: "listen", classified: classifyJoinError(err) },
            contexts: sessionContext(codeRef.current, appCheck !== null),
          });
          setErrorDetails(describeError(err));
          setError("CONNECTION_ERROR");
          setStatus("error");
        },
      );
    },
    [db, uid, appCheck],
  );

  /**
   * Follow the session's stored destination.
   *
   * A refusal here is not the session's failure. The field is an addition to
   * a session that works without it, so a listener the rules turn away — a
   * deployment whose rules are older than its client, a session past its 24
   * hours — leaves the session exactly as it was before the field existed,
   * and says so to Sentry rather than to the user.
   */
  const listenForDestination = useCallback(
    (sessionCode: string) => {
      if (destinationStore === null) return;
      destinationUnsubRef.current?.();
      destinationUnsubRef.current = destinationStore.watch(
        sessionCode,
        (next) =>
          setDestinationState((previous) =>
            sameDestination(previous, next) ? previous : next,
          ),
        (refused) => {
          console.warn("[session] destination listener refused:", refused);
          Sentry.captureException(refused, {
            tags: { phase: "destination-listen" },
            contexts: sessionContext(codeRef.current, appCheck !== null),
          });
          setDestinationState(null);
        },
      );
    },
    [destinationStore, appCheck],
  );

  /** Record a handshake failure once, in the shape the UI and the caller need. */
  const fail = useCallback(
    (code: SessionErrorCode, details: string | null): SessionFailure => {
      setErrorDetails(details);
      setError(code);
      setStatus("error");
      return { code, details };
    },
    [],
  );

  /** Create a new live session as the creator (index 0). */
  const createSession = useCallback(
    async (signal: AbortSignal): Promise<Result<string, SessionFailure>> => {
      setStatus("connecting");
      setError(null);
      setErrorDetails(null);

      // Drawn here, but kept off the screen until the database holds it. The
      // code and its share buttons used to appear at this point, before the
      // write below — "usable immediately, even if RTDB is slow or offline".
      // But a joiner can do nothing with a code the database has not accepted:
      // the rules refuse every read of a session that was never written. So a
      // creator whose write had not landed — still connecting, a device that
      // could not connect at all, a code already taken and about to be
      // redrawn — handed out a link that could only read "Session not found".
      let sessionCode = generateCode();

      try {
        // Shared with every other RTDB consumer and already in flight since
        // app start, so this is normally already settled — it is a barrier,
        // not a fetch. It never rejects; an unattested outcome still proceeds.
        await appCheckReady;
        // One atomic write: the session exists whole or not at all. As three
        // sequential writes, a failure between them left a session with
        // `created` and no slot 0, whose code nobody could use. The server
        // stamps `created`, and the rules require it to equal their `now`, so
        // no device clock can shorten or extend the session's 24 hours.
        //
        // `created` is write-once, so a refusal means somebody holds the code
        // already: draw another rather than fail. Reported as CREATE_FAILED,
        // the Retry that followed reloaded into the taken code — and joined a
        // stranger's session when it was still live.
        for (let attempt = 1; ; attempt++) {
          try {
            await withRetry(
              () =>
                update(ref(db, `sessions/${sessionCode}`), {
                  created: serverTimestamp(),
                  creatorUid: uid,
                  "slots/0": uid,
                }),
              signal,
              3,
              isTransientError,
            );
            break;
          } catch (refused) {
            if (isTransientError(refused) || attempt >= MAX_CODE_ATTEMPTS) {
              throw refused;
            }
            sessionCode = generateCode();
          }
        }

        // Torn down while the write was in flight. The session exists, but
        // there is nobody to show it to, and publishing it now would hand this
        // run's state to whichever handshake replaced it.
        if (signal.aborted) {
          return err({ code: "CREATE_FAILED", details: "aborted" });
        }

        // Only now does the code name a session, so only now does it reach
        // the screen, the share buttons and the URL. Written to the URL up
        // front, a failed create left it there, and Retry reloaded into a join
        // of a session that did not exist.
        creatorUidRef.current = uid;
        setCreatorUid(uid);
        ownSlotRef.current = 0;
        setOwnIndex(0);
        setCode(sessionCode);
        setStatus("ready");

        const url = new URL(window.location.href);
        url.searchParams.set("code", sessionCode);
        history.replaceState(null, "", url.toString());

        // Attach the listener only once slot 0 is ours: the participants are
        // readable by slot holders of a live session and nobody else, so a
        // listener attached before the write is rejected with
        // permission_denied. (joinSession attaches its own after the claim.)
        listenForParticipants(sessionCode);
        listenForDestination(sessionCode);

        return ok(sessionCode);
      } catch (thrown) {
        if (signal.aborted) {
          return err({ code: "CREATE_FAILED", details: "aborted" });
        }
        console.error("[session] create failed:", thrown);
        Sentry.captureException(thrown, {
          tags: { phase: "create", classified: classifyJoinError(thrown) },
          contexts: sessionContext(sessionCode, appCheck !== null),
        });
        return err(fail("CREATE_FAILED", describeError(thrown)));
      }
    },
    [
      db,
      uid,
      appCheck,
      appCheckReady,
      listenForParticipants,
      listenForDestination,
      fail,
    ],
  );

  /** Join an existing session. */
  const joinSession = useCallback(
    async (
      sessionCode: string,
      signal: AbortSignal,
    ): Promise<Result<string, SessionFailure>> => {
      setStatus("connecting");
      setError(null);
      setErrorDetails(null);

      // Before anything reaches the database: the code becomes a path, and
      // a mangled link used to fall through to creating a new session, so
      // the joiner sat alone believing they had joined.
      if (!isValidCode(sessionCode)) {
        return err(fail("INVALID_CODE", null));
      }

      let attestation = "pending";
      try {
        attestation = (await appCheckReady).reason;

        // Only the two fields the join needs, never the session node. The
        // node includes `participants`, which only slot holders may read —
        // and nobody holds a slot yet at this point, so a whole-node read is
        // refused for every joiner.
        //
        // The `.read` rule is `created > now - 24h`. For a session that was
        // never written, `created` is null and RTDB compares null to a number
        // as false — so a missing session is *denied*, not returned empty.
        // Classifying that denial here rather than in the shared catch is what
        // makes SESSION_NOT_FOUND reachable at all; the branch below could
        // never fire against real rules, because `get` throws before it can
        // return a null snapshot.
        //
        // But a denial is a statement about the session only if this device
        // may read at all, so that is checked before the session is blamed —
        // the same proof `claimSlot` demands before it calls a refused claim a
        // lost race. A device that may not read goes to the shared catch,
        // which reports it and calls it a permission failure.
        const field = (name: "created" | "creatorUid") =>
          get(ref(db, `sessions/${sessionCode}/${name}`));
        let snaps;
        try {
          snaps = await withRetry(
            () => Promise.all([field("created"), field("creatorUid")]),
            signal,
            3,
            isTransientError,
          );
        } catch (readRefused) {
          if (
            !signal.aborted &&
            classifyJoinError(readRefused) === "JOIN_PERMISSION_DENIED" &&
            (await canReadAtAll(db))
          ) {
            return err(fail("SESSION_NOT_FOUND", describeError(readRefused)));
          }
          throw readRefused;
        }
        const created = snaps[0].val() as number | null;
        const sessionCreator = snaps[1].val() as string | null;

        if (!sessionCreator) {
          return err(fail("SESSION_NOT_FOUND", null));
        }

        if (created && Date.now() - created > SESSION_TTL_MS) {
          return err(fail("SESSION_EXPIRED", null));
        }

        // No client-side count: the database decides. `claimSlot` returns null
        // only when all five write-once keys are genuinely taken, which is a
        // fact about the session rather than this client's view of it.
        const slot = await withRetry(
          () => claimSlot(db, sessionCode, uid, false),
          signal,
          3,
          isTransientError,
        );
        if (slot === null) {
          return err(fail("SESSION_FULL", null));
        }

        creatorUidRef.current = sessionCreator;
        setCreatorUid(sessionCreator);
        ownSlotRef.current = slot;

        setCode(sessionCode);
        setOwnIndex(slot);
        setStatus("ready");

        listenForParticipants(sessionCode);
        listenForDestination(sessionCode);
        return ok(sessionCode);
      } catch (thrown) {
        if (signal.aborted) {
          return err({ code: "JOIN_FAILED", details: "aborted" });
        }
        // No promotion on a failed attestation. It used to relabel any opaque failure
        // as an attestation block, written when a failed attestation was the
        // rare suspected cause. It is not rare: App Check reports ~89% of RTDB
        // requests unverified while enforcement is off, so the promotion fired
        // on nearly every device and buried whatever actually went wrong under
        // "your browser may be blocking storage or attestation". The tag below
        // keeps the signal where it belongs — in telemetry, not in a verdict
        // handed to the user.
        const classified = classifyJoinError(thrown);
        console.error("[session] join failed:", thrown, "→", classified);
        Sentry.captureException(thrown, {
          tags: { phase: "join", classified, attestation },
          contexts: sessionContext(sessionCode, appCheck !== null),
        });
        return err(fail(classified, describeError(thrown)));
      }
    },
    [
      db,
      uid,
      appCheck,
      appCheckReady,
      listenForParticipants,
      listenForDestination,
      fail,
    ],
  );

  /**
   * Update the local display name.
   *
   * Persisted to localStorage and pushed into state; the `presence` node picks
   * it up on the next tick and writes it, because a name change is one of its
   * admission conditions. This used to reach for a cached position and call
   * the writer directly.
   */
  const setOwnName = useCallback((raw: string) => {
    setOwnNameState(saveDisplayName(raw));
  }, []);

  /** Report a destination write the database turned down; never thrown. */
  const reportDestinationFailure = useCallback(
    (action: "set" | "clear", detail: string) => {
      console.warn(`[session] destination ${action} failed:`, detail);
      Sentry.captureMessage("destination_write_failed", {
        level: "warning",
        tags: { destination_action: action },
        extra: { detail },
        contexts: sessionContext(codeRef.current, appCheck !== null),
      });
    },
    [appCheck],
  );

  const setDestination = useCallback(
    (point: LatLng) => {
      const sessionCode = codeRef.current;
      const slot = ownSlotRef.current;
      if (destinationStore === null || sessionCode === null || slot === null) {
        return;
      }
      // Not awaited by the caller: this runs inside the tap that opens the
      // navigation app, and RTDB hands the write to the open socket before
      // the page goes to the background.
      void destinationStore.write(sessionCode, slot, point).then((result) => {
        if (!result.ok) {
          reportDestinationFailure("set", describeResourceError(result.error));
        }
      });
    },
    [destinationStore, reportDestinationFailure],
  );

  const clearDestination = useCallback(() => {
    const sessionCode = codeRef.current;
    if (destinationStore === null || sessionCode === null) return;
    void destinationStore.clear(sessionCode).then((result) => {
      if (!result.ok) {
        reportDestinationFailure("clear", describeResourceError(result.error));
      }
    });
  }, [destinationStore, reportDestinationFailure]);

  /**
   * Remove own presence but stay in the session, still listening — for a
   * device that stops sharing without leaving. The next presence write puts
   * it back.
   */
  const withdraw = useCallback(() => {
    // Read, never clear. Clearing here and then gating the removal on it made
    // cleanup non-idempotent: a second call — which React will make whenever
    // this callback's identity changes — found a null slot and skipped the
    // removal, leaving our participant node behind to drag the midpoint.
    // `remove` is itself idempotent, so running twice costs nothing.
    const slot = ownSlotRef.current;

    if (codeRef.current !== null && slot !== null) {
      // The write side is the graph's; removal is not a derivation, so it
      // stays here. Only `participants/{slot}` goes — the `slots/{i}` claim is
      // write-once and stays, so a reconnect comes back to the same slot and
      // the same colour. `onDisconnect` is the backstop if this does not
      // complete during unload.
      presence.remove(codeRef.current, slot);
    }
  }, [presence]);

  /** Detach the listener and remove own presence. */
  const cleanup = useCallback(() => {
    if (unsubRef.current) {
      unsubRef.current();
      unsubRef.current = null;
    }
    if (destinationUnsubRef.current) {
      destinationUnsubRef.current();
      destinationUnsubRef.current = null;
    }
    withdraw();
  }, [withdraw]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      cleanup();
    };
  }, [cleanup]);

  return {
    status,
    code,
    creatorUid,
    ownIndex,
    ownName,
    participants,
    away,
    destination,
    canStoreDestination: destinationStore !== null,
    error,
    errorDetails,
    createSession,
    joinSession,
    setOwnName,
    setDestination,
    clearDestination,
    withdraw,
    cleanup,
  };
}
