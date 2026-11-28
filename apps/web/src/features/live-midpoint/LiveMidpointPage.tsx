import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { useAuth } from "../../hooks/useAuth";
import { useServices } from "../../components/ServicesProvider";
import { useNetworkStatus } from "../../hooks/useNetworkStatus";
import type { Connectivity } from "../../hooks/useNetworkStatus";
import { useServerTimeOffset } from "../../hooks/useServerTimeOffset";
import { useLiveGeolocation } from "./hooks/useLiveGeolocation";
import type { GeoStatus } from "./hooks/useLiveGeolocation";
import { useLiveSession } from "./hooks/useLiveSession";
import { useOverlayInsets } from "./hooks/useOverlayInsets";
import { useGraph, useGraphRuntime } from "./graph/useGraph";
import type { OtherParticipantView, TravelProfile } from "./graph/types";
import type { RankedVenue } from "./lib/venue-ranking";
import { normalizeCode } from "./lib/session-code";
import { participantInitial } from "./lib/display-name";
import type { ParticipantIndex } from "./lib/participant-config";
import { MAX_PARTICIPANTS } from "./lib/participant-config";
import LiveMap from "./components/LiveMap";
import type { MapParticipant } from "./components/LiveMap";
import SessionBadge from "./components/SessionBadge";
import WaitingCard from "./components/WaitingCard";
import MidpointCard from "./components/MidpointCard";
import SessionErrorPanel from "./components/SessionErrorPanel";
import { pendingWhileReloading } from "../../lib/stale-chunk-reload";
import "./styles/live-midpoint.css";

// Lazy-load VenueListCard — only needed when Places API key is configured
const VenueListCard = lazy(
  pendingWhileReloading(() => import("./components/VenueListCard")),
);

/**
 * What the banner says when the page cannot talk to the database. Two
 * messages, because "You are offline" over a map still loading its tiles told
 * the user to fix a network that was working.
 */
const CONNECTIVITY_BANNER: Record<Exclude<Connectivity, "online">, string> = {
  offline: "app.offline",
  unreachable: "app.serverUnreachable",
};

type GeoErrorStatus = Extract<GeoStatus, "denied" | "unavailable" | "error">;

/** The location failures that replace the page, and what each one says. */
const GEO_ERROR_SCREENS: Record<
  GeoErrorStatus,
  { icon: string; title: string; instructions: string; offerReload: boolean }
> = {
  // Reload as well as Try again: WebKit (every iOS browser) fixes a page's
  // denial for the page's lifetime, so there only a reload asks again — and an
  // installed PWA has no reload control of its own.
  denied: {
    icon: "\u{1F4CD}",
    title: "live.geoDenied",
    instructions: "live.geoDeniedInstructions",
    offerReload: true,
  },
  unavailable: {
    icon: "\u{1F4CD}",
    title: "live.geoUnavailable",
    instructions: "live.geoUnavailableInstructions",
    offerReload: false,
  },
  error: {
    icon: "\u23F2",
    title: "live.geoTimeout",
    instructions: "live.geoTimeoutInstructions",
    offerReload: false,
  },
};

/**
 * Read ?code= from the URL, normalised but not validated: `joinSession`
 * validates, so a mangled code fails as INVALID_CODE. Filtered out here, it
 * read as no code at all, and the page created a new session in place of the
 * one the link named — the joiner sat alone, believing they had joined.
 */
function getCodeFromURL(): string | null {
  const raw = new URLSearchParams(window.location.search).get("code");
  if (!raw) return null;
  return normalizeCode(raw);
}

/** Auth gate — waits for Firebase Anonymous Auth before rendering inner page. */
export default function LiveMidpointPage() {
  const { t } = useTranslation();
  const auth = useAuth();

  if (auth.status === "loading") {
    return (
      <div className="live-page">
        <div className="live-status">{t("live.connecting")}</div>
      </div>
    );
  }

  if (auth.status === "error") {
    return (
      <SessionErrorPanel errorCode={auth.code} errorDetails={auth.message} />
    );
  }

  return <LiveMidpointInner uid={auth.uid} />;
}

/** Inner page — only renders after auth is resolved. */
function LiveMidpointInner({ uid }: { uid: string }) {
  const { t } = useTranslation();
  const geo = useLiveGeolocation();
  const session = useLiveSession(uid);
  const networkStatus = useNetworkStatus();
  const serverTimeOffsetMs = useServerTimeOffset();

  // ── The derived pipeline ──
  // slots → midpoint → venues → destination → routes, declared in
  // graph/edges.ts and executed in topological order. One subscription
  // replaces the four-hook render cascade, and the snapshot only changes when
  // a value actually changed, so the memo() on the cards below holds.
  const { graphPorts } = useServices();
  const runtime = useGraphRuntime(graphPorts);
  const placesEnabled = graphPorts.placesEnabled;
  const graph = useGraph(runtime);

  // ── Overlay footprint ──
  // The map runs full-bleed under the top bar and the sheet, so the camera
  // has to be told what they cover or it frames people underneath. Callback
  // refs held in state, so the measurement follows the elements themselves.
  const [pageEl, setPageEl] = useState<HTMLElement | null>(null);
  const [topbarEl, setTopbarEl] = useState<HTMLDivElement | null>(null);
  const [sheetEl, setSheetEl] = useState<HTMLDivElement | null>(null);
  const overlay = useOverlayInsets(pageEl, topbarEl, sheetEl);
  const overlayStyle = useMemo(
    () =>
      ({
        "--live-lift-left": `${overlay.liftLeft}px`,
        "--live-lift-right": `${overlay.liftRight}px`,
      }) as CSSProperties,
    [overlay.liftLeft, overlay.liftRight],
  );

  // Feed session and GPS state in. These are event streams, not graph nodes:
  // the graph derives from them, never the other way round.
  //
  // `ownPosition` comes straight from geolocation. It used to be mirrored
  // through `useLiveSession` — geo → updateOwnLocation → setOwnPosition →
  // render → setSources — which cost two commits per fix and let position and
  // accuracy in the same slot vector come from two different fixes, because
  // accuracy was already read directly from `geo`.
  useEffect(() => {
    runtime.setSources({
      ownSlot: session.ownIndex,
      ownPosition: geo.position,
      ownAccuracy: geo.accuracy,
      participants: session.participants,
      sessionCode: session.code,
      ownUid: uid,
      ownName: session.ownName,
      sessionStatus: session.status,
      serverTimeOffsetMs,
      storedDestination: session.destination?.point ?? null,
    });
  }, [
    runtime,
    uid,
    session.ownIndex,
    session.participants,
    session.code,
    session.ownName,
    session.status,
    session.destination,
    geo.position,
    geo.accuracy,
    serverTimeOffsetMs,
  ]);

  // Turning location off is turning sharing off. The denial clears the
  // position, so nothing new is published; this takes down what already was,
  // which would otherwise stay on everyone's map — and in the database — until
  // the page closed. Transient GPS failures keep the last fix on purpose.
  const { withdraw } = session;
  useEffect(() => {
    if (geo.status === "denied") withdraw();
  }, [geo.status, withdraw]);

  // Selection and travel mode live in the graph rather than in React state.
  // Mirroring them would give two sources of truth: the list would highlight
  // a venue the graph had already stopped routing to.
  const handleSelectVenue = useCallback(
    (venue: RankedVenue | null) => {
      runtime.setSources({ selectedVenueId: venue?.id ?? null });
    },
    [runtime],
  );

  const handleProfileChange = useCallback(
    (profile: TravelProfile) => {
      runtime.setSources({ travelProfile: profile });
    },
    [runtime],
  );

  // ── View projections ──
  // The graph already hands back referentially stable `slots` and `routes`
  // (SlotVector is compared element-wise, so an unchanged roster reuses the
  // previous object). Projecting them with a bare `.map()` in the render body
  // threw that stability away: this component re-renders on every GPS fix and
  // every RTDB heartbeat, and each fresh array re-ran LiveMap's effects —
  // `setData` on five route sources, re-serialising thousands of coordinate
  // pairs per second for geometry that had not changed. Memoising on the
  // stable inputs is what makes the graph's work actually pay.
  const { slots, routes } = graph;

  const mapParticipants = useMemo<MapParticipant[]>(() => {
    const out: MapParticipant[] = [];
    for (const slot of slots.occupied) {
      const position = slots.positions[slot];
      if (!position) continue;
      const isOwn = slot === slots.ownSlot;
      out.push({
        position,
        accuracy: slots.accuracy[slot] ?? 0,
        index: slot,
        isOwn,
        stale: slots.stale[slot] ?? false,
        label: isOwn ? null : participantInitial(slots.names[slot], slot),
      });
    }
    return out;
  }, [slots]);

  // Slot-keyed route geometries — LiveMap paints routes[i] on the `route-{i}`
  // layer in PARTICIPANT_COLORS[i], so this must be indexed by slot.
  const routeGeometries = useMemo(
    () => routes.map((r) => r?.geometry ?? null),
    [routes],
  );

  // Everyone else in the session: the ones publishing, and the ones who left
  // the app without leaving the session, whose pills stay, greyed. Someone
  // away is by definition not occupying a slot of the vector.
  const { away } = session;
  const badgeParticipants = useMemo(
    () =>
      [
        ...slots.occupied
          .filter((slot) => slot !== slots.ownSlot)
          .map((slot) => ({
            index: slot,
            connected: true,
            name: slots.names[slot] ?? null,
          })),
        ...away
          .filter((person) => slots.positions[person.index] == null)
          .map((person) => ({
            index: person.index,
            connected: false,
            name: person.name,
          })),
      ].sort((a, b) => a.index - b.index),
    [slots, away],
  );

  // `slots` is a new object on every fix; the session's own array is handed
  // on untouched whenever the filter drops nobody, which is nearly always.
  const awayParticipants = useMemo(() => {
    const absent = away.filter(
      (person) => slots.positions[person.index] == null,
    );
    return absent.length === away.length ? away : absent;
  }, [slots, away]);

  const otherParticipants = useMemo<OtherParticipantView[]>(() => {
    const out: OtherParticipantView[] = [];
    for (const slot of slots.occupied) {
      if (slot === slots.ownSlot) continue;
      const position = slots.positions[slot];
      if (!position) continue;
      out.push({
        index: slot,
        route: routes[slot] ?? null,
        position,
        stale: slots.stale[slot] ?? false,
        name: slots.names[slot] ?? null,
      });
    }
    return out;
  }, [slots, routes]);

  // ── Setting off stores where to ──
  // The first Navigate tap writes down the destination this device shows, so
  // it stands once the people it was worked out from stop reporting — which
  // tapping Navigate is itself the cause of. From then on every device shows
  // and routes to the stored point — a venue picked here before the tap
  // becomes that point, and no venue can be picked over it afterwards — so a
  // later tap finds nothing to write.
  //
  // Read through a ref: the card is memoised, and a handler rebuilt on every
  // GPS fix would re-render it for nothing.
  const shownDestination = graph.destination ?? graph.midpoint;
  const navigateRef = useRef({
    shown: shownDestination,
    stored: session.destination?.point ?? null,
    store: session.setDestination,
    enabled: session.canStoreDestination,
  });
  navigateRef.current = {
    shown: shownDestination,
    stored: session.destination?.point ?? null,
    store: session.setDestination,
    enabled: session.canStoreDestination,
  };
  const handleNavigate = useCallback(() => {
    const { shown, stored, store, enabled } = navigateRef.current;
    if (!enabled || shown === null) return;
    if (stored !== null && stored.lat === shown.lat && stored.lng === shown.lng)
      return;
    store(shown);
  }, []);

  // Back to a meeting point worked out from where people are. A venue picked
  // before the destination was stored goes with it: it would otherwise come
  // back as this device's destination alone, the moment the list returned.
  const { clearDestination } = session;
  const handleRecalculate = useCallback(() => {
    runtime.setSources({ selectedVenueId: null });
    clearDestination();
  }, [runtime, clearDestination]);

  // ── Initialize: stream GPS, and create or join the session ──
  // Both effects are plain start/stop pairs with no run-once guard. They used
  // to share one effect behind an `initRef` guard, which StrictMode — on in
  // every `npm run dev` — defeats: its mount → unmount → mount cycle ran the
  // geolocation hook's cleanup (clearWatch) and aborted the handshake, and the
  // guard then stopped the second mount restarting either. Local dev has
  // never streamed a position since 05365d9 for exactly that reason.
  const { start: startGeo, stop: stopGeo } = geo;
  useEffect(() => {
    startGeo();
    return stopGeo;
  }, [startGeo, stopGeo]);

  // Read once per mount, not inside the effect: createSession rewrites the URL
  // to ?code=<new code>, so a re-run that read it again would try to *join*
  // the session its aborted predecessor never wrote.
  const [urlCode] = useState(getCodeFromURL);

  // The handshake returns a Result rather than throwing. It used to throw into
  // this effect with no `.catch()`, so every failed join raised an unhandled
  // rejection on top of the Sentry event the hook already recorded. The
  // controller cancels the retry loop if we unmount mid-handshake; both
  // handshakes check it before their first write, so an aborted run leaves
  // nothing behind for the next one to trip over.
  useEffect(() => {
    const controller = new AbortController();

    void (async () => {
      const result =
        urlCode !== null
          ? await session.joinSession(urlCode, controller.signal)
          : await session.createSession(controller.signal);
      // The failure is already reflected in session state, which drives the
      // error panel below; nothing further to do but leave a breadcrumb.
      if (!result.ok && !controller.signal.aborted) {
        console.warn("[live] session handshake failed:", result.error.code);
      }
    })();

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one handshake per mount
  }, []);

  // Own location no longer needs piping to Firebase from here: the graph's
  // `presence` node owns that write, with the debounce, admission control,
  // retry, timeout and breaker every other effectful node gets.

  // ── Leaving the page ──
  // Take own position down at once, rather than when the server notices the
  // socket has gone. Only that: `beforeunload` and `pagehide` announce a
  // departure the page does not always make — a navigation handed to another
  // app, a prompt dismissed — and this used to stop GPS and detach the
  // session listener as well, neither of which anything restarted. The page
  // lived on, deaf: everyone else went "Outdated" and then, two minutes
  // later, was gone from it. A page that really is unloading takes its
  // listener and its GPS watch with it; one that is not keeps them, and the
  // next heartbeat puts the position back.
  const withdrawRef = useRef(session.withdraw);
  withdrawRef.current = session.withdraw;

  useEffect(() => {
    const handleUnload = () => {
      withdrawRef.current();
    };
    // Restored from the back/forward cache, the page comes back with its
    // socket closed by the freeze and its GPS watch suspended; a reload
    // rebuilds both from a known state.
    const handleShow = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    // pagehide also fires on iOS Safari, where beforeunload is unreliable.
    window.addEventListener("beforeunload", handleUnload);
    window.addEventListener("pagehide", handleUnload);
    window.addEventListener("pageshow", handleShow);
    return () => {
      window.removeEventListener("beforeunload", handleUnload);
      window.removeEventListener("pagehide", handleUnload);
      window.removeEventListener("pageshow", handleShow);
      // Intentionally do NOT call handleUnload() here. The session and
      // geolocation hooks already tear themselves down on unmount via their
      // own cleanup effects. Running the full teardown on every React unmount
      // breaks StrictMode's dev remount cycle (mount→unmount→mount), where the
      // init effect is guarded by initRef and never restarts GPS/the listener.
    };
  }, []);

  // ── Error states ──
  // Every location failure gets the same way out. The denied screen used to
  // have none, and it is where a phone with its Location toggle off lands:
  // Chrome reports that as PERMISSION_DENIED and offers its "turn on location"
  // dialog only for a request made inside a tap, so a reload never recovers.
  if (
    geo.status === "denied" ||
    geo.status === "unavailable" ||
    geo.status === "error"
  ) {
    const screen = GEO_ERROR_SCREENS[geo.status];
    return (
      <div className="live-page">
        <div className="live-error">
          <div className="live-error-icon">{screen.icon}</div>
          <div className="live-error-title">{t(screen.title)}</div>
          <div className="live-error-message">{t(screen.instructions)}</div>
          <div className="live-error-actions">
            <button
              type="button"
              className="live-btn live-btn-primary"
              onClick={() => geo.start()}
            >
              {t("common.retry")}
            </button>
            {screen.offerReload && (
              <button
                type="button"
                className="live-btn live-btn-secondary"
                onClick={() => window.location.reload()}
              >
                {t("app.reload")}
              </button>
            )}
          </div>
          {/* Open, so a screenshot of this screen carries the reason. */}
          {geo.error && (
            <details className="live-error-details" open>
              <summary>{t("live.errorDetails")}</summary>
              <code>{geo.error}</code>
            </details>
          )}
        </div>
      </div>
    );
  }

  if (graph.phase === "error") {
    return (
      <SessionErrorPanel
        errorCode={session.error ?? "CONNECTION_ERROR"}
        errorDetails={session.errorDetails}
      />
    );
  }

  const ownIndex = session.ownIndex ?? (0 as ParticipantIndex);

  const isConnected =
    graph.phase === "connected" || graph.phase === "some_stale";

  // Read own position back out of the slot vector rather than from a second
  // source: everything on screen is keyed by slot, and this is that index.
  const ownPosition =
    slots.ownSlot === null ? null : (slots.positions[slots.ownSlot] ?? null);

  return (
    <main className="live-page" ref={setPageEl} style={overlayStyle}>
      <LiveMap
        participants={mapParticipants}
        midpoint={graph.midpoint}
        routes={routeGeometries}
        venues={graph.venues}
        selectedVenue={graph.selectedVenue}
        insets={overlay.insets}
      />

      {/* Everything drawn over the top of the map. Measured, like the sheet:
          an overlay outside these two is one the camera cannot see. */}
      <div className="live-topbar" ref={setTopbarEl}>
        {session.code && (
          <SessionBadge
            code={session.code}
            phase={graph.phase}
            ownConnected={geo.status === "watching"}
            ownIndex={ownIndex}
            ownName={session.ownName}
            onNameChange={session.setOwnName}
            canInvite={
              session.participants.length + awayParticipants.length + 1 <
              MAX_PARTICIPANTS
            }
            participants={badgeParticipants}
          />
        )}

        {networkStatus.connectivity !== "online" && (
          <div className="live-offline-banner" role="status">
            <span aria-hidden="true">&#9888;</span>
            {t(CONNECTIVITY_BANNER[networkStatus.connectivity])}
          </div>
        )}

        {/* The graph knew, and nothing said so: the others saw this
            participant go stale while their own screen looked fine. A lost
            connection already has its banner. */}
        {networkStatus.connectivity === "online" && graph.presenceFailed && (
          <div className="live-offline-banner" role="status">
            <span aria-hidden="true">&#9888;</span>
            {t("live.presenceFailed")}
          </div>
        )}
      </div>

      <div className="live-sheet" ref={setSheetEl}>
        {/* Until the database holds the session there is nothing to share
            and nobody to wait for, and a bare map said neither. A joiner sat
            on one for as long as its handshake took — forever, on a device
            that could not connect — and a creator would too, now that its
            code appears only once the session is written. */}
        {session.code === null && graph.phase === "creating" && (
          <div
            className="live-card live-glass live-waiting-shimmer live-handshake"
            role="status"
          >
            {t(urlCode === null ? "live.creating" : "live.connecting")}
          </div>
        )}

        {/* The card is there whenever there is somewhere to go — not only
            while someone else is reporting. Keyed on that, the other person
            switching apps swapped it for "Waiting for others to join". */}
        {session.code &&
          (graph.midpoint && ownPosition ? (
            <>
              {/* Not while a destination is stored: there is nothing to pick
                  over it, and an empty "Nearby venues" would say otherwise. */}
              {placesEnabled && graph.meetingBasis !== "stored" && (
                <Suspense fallback={null}>
                  <VenueListCard
                    venues={graph.venues}
                    loading={graph.venuesLoading}
                    selectedVenue={graph.selectedVenue}
                    onSelectVenue={handleSelectVenue}
                  />
                </Suspense>
              )}
              <MidpointCard
                ownIndex={ownIndex}
                ownPosition={ownPosition}
                ownRoute={routes[ownIndex] ?? null}
                otherParticipants={otherParticipants}
                awayParticipants={awayParticipants}
                destination={shownDestination ?? graph.midpoint}
                travelProfile={graph.travelProfile}
                onProfileChange={handleProfileChange}
                selectedVenueName={graph.selectedVenue?.displayName ?? null}
                meetingBasis={graph.meetingBasis}
                routesStale={graph.routesDegraded}
                onNavigate={handleNavigate}
                onRecalculate={
                  graph.meetingBasis === "stored" && isConnected
                    ? handleRecalculate
                    : null
                }
              />
            </>
          ) : (
            <WaitingCard code={session.code} />
          ))}
      </div>
    </main>
  );
}
