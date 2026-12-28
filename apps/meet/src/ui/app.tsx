import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Scene, SceneContent } from "../map/scene";
import { pathOf, readAddress, type Address } from "../session/address";
import { createSession, OpenSession } from "../session/open";
import type { TravelMode } from "../session/protocol";
import { view, type View } from "../view";
import { JoinSheet, StartSheet } from "./entry";
import { FrameIcon } from "./icons";
import { MeetSheet } from "./meet";
import { PlacesSheet } from "./places";
import { useScreenOn } from "./screen-on";

/** With no answer from the session, the map is there all the same after this. */
const MAP_AT_LATEST_MS = 4000;

/** A list that closed by itself leaves other buttons where its own were. A tap already on its way is over by then. */
const SETTLE_MS = 600;

const EMPTY: SceneContent = { people: [], target: null, spots: [] };

/** The map behind everything. Its code is large, and is loaded once the sheet says something. */
function MapStage({
  wanted,
  content,
  sheet,
}: {
  readonly wanted: boolean;
  readonly content: SceneContent;
  readonly sheet: HTMLElement | null;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [scene, setScene] = useState<Scene | null>(null);
  const [failed, setFailed] = useState(false);
  const [following, setFollowing] = useState(true);

  useEffect(() => {
    if (!wanted) return;
    let gone = false;
    let made: Scene | null = null;
    import("../map/scene")
      .then(({ Scene: Made }) => {
        if (gone || container.current === null) return;
        made = new Made(container.current, setFollowing);
        setScene(made);
      })
      .catch(() => setFailed(true));
    return () => {
      gone = true;
      made?.destroy();
    };
  }, [wanted]);

  useEffect(() => {
    if (scene === null || sheet === null) return;
    const measure = () => {
      const box = sheet.getBoundingClientRect();
      const wide = box.width < window.innerWidth * 0.6;
      scene.setPadding({
        top: 0,
        right: 0,
        bottom: wide ? 0 : Math.max(0, window.innerHeight - box.top),
        left: wide ? box.right : 0,
      });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(sheet);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [scene, sheet]);

  useEffect(() => scene?.show(content), [scene, content]);

  return (
    <>
      <div className="map" ref={container} />
      {failed && (
        <p className="pill" role="status">
          This browser can't draw the map. Everything else works.
        </p>
      )}
      {!following && (
        <button
          type="button"
          className="reframe"
          aria-label="Show everyone"
          onClick={() => scene?.follow(true)}
        >
          <FrameIcon />
        </button>
      )}
    </>
  );
}

function Over({
  reason,
  onRestart,
  onRejoin,
}: {
  readonly reason: "left" | "ended" | "not-found" | "broken";
  readonly onRestart: () => void;
  readonly onRejoin: (() => void) | null;
}) {
  const text = {
    left: ["You left", "The others no longer see your location."],
    ended: [
      "This session has ended",
      "Its link no longer works, and everyone's location is deleted.",
    ],
    "not-found": [
      "This link doesn't open a session",
      "It may have ended. Sessions last 24 hours.",
    ],
    broken: [
      "This link is incomplete",
      "Ask your friend to send it again, and open it from their message.",
    ],
  }[reason];
  return (
    <>
      <header>
        <h1>{text[0]}</h1>
        <p className="lead">{text[1]}</p>
      </header>
      <div className="actions">
        <button type="button" className="primary" onClick={onRestart}>
          Start a new one
        </button>
        {onRejoin !== null && (
          <button type="button" className="secondary" onClick={onRejoin}>
            Join again
          </button>
        )}
      </div>
    </>
  );
}

const TICK_MS = 15_000;

/** This phone's time, moving on often enough for "3 min ago" to stay true. */
function useClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = setInterval(tick, TICK_MS);
    // Compatibility: a page in the background may not be ticked for minutes.
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return now;
}

function useView(session: OpenSession): View {
  const link = useSyncExternalStore(
    session.link.subscribe,
    session.link.getState,
  );
  const location = useSyncExternalStore(
    session.locator.subscribe,
    session.locator.getState,
  );
  const clock = useClock();
  return useMemo(() => view(link, location, clock), [link, location, clock]);
}

/** Which buttons the sheet's main row holds, as far as a finger could mistake one for another. */
function rowOf(shown: View): string {
  if (shown.screen !== "meet") return shown.screen;
  const { status } = shown;
  return "proposalId" in status
    ? `${status.kind} ${status.proposalId}`
    : status.kind;
}

/** Whether this has changed in the last moment. True from the very drawing that shows the change. */
function useIsNew(value: string | boolean): boolean {
  const [known, setKnown] = useState({ value, isNew: false });
  if (known.value !== value) setKnown({ value, isNew: true });
  useEffect(() => {
    if (!known.isNew) return;
    const timer = setTimeout(
      () => setKnown({ value: known.value, isNew: false }),
      SETTLE_MS,
    );
    return () => clearTimeout(timer);
  }, [known]);
  return known.isNew;
}

function SessionSheet({
  session,
  onOpened,
  onContent,
  onRestart,
  onRejoin,
}: {
  readonly session: OpenSession;
  /** The session has said what is in it, or that there is none. */
  readonly onOpened: () => void;
  readonly onContent: (content: SceneContent) => void;
  readonly onRestart: () => void;
  readonly onRejoin: () => void;
}) {
  const shown = useView(session);
  const location = session.locator.getState();
  const isIn = shown.screen === "meet";
  const isOpen = shown.screen !== "connecting";
  useEffect(() => {
    if (isOpen) onOpened();
  }, [isOpen, onOpened]);

  // The list of places is open while one of them is picked, and closes when that
  // one is no longer offered.
  const [pick, setPick] = useState<string | null>(null);
  const offers = shown.screen === "meet" ? shown.offers : [];
  const picked = offers.find(({ place }) => place.id === pick) ?? null;
  // It then closes under a finger that may be on its way to a button, and
  // another button is there now. So for a moment nothing can be pressed.
  const hasClosed = pick !== null && picked === null;
  useEffect(() => {
    if (!hasClosed) return;
    const timer = setTimeout(() => setPick(null), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [hasClosed]);
  // The same goes for one row of buttons when others take their place: "Agree"
  // comes where "Meet here" was, and "Meet here" grows where "Places nearby" was.
  const isNewRow = useIsNew(rowOf(shown));
  const hasNewOffer = useIsNew(offers.length > 0);
  const isRowHeld = isNewRow || (hasNewOffer && offers.length === 0);
  const meeting = useRef<HTMLDivElement>(null);
  const isListOpen = picked !== null;
  const wasListOpen = useRef(false);
  useEffect(() => {
    // The focus was in the list. It goes to what the sheet says instead.
    if (wasListOpen.current && !isListOpen) {
      meeting.current?.querySelector("h1")?.focus();
    }
    wasListOpen.current = isListOpen;
  }, [isListOpen]);

  useEffect(() => {
    if (shown.screen !== "meet") {
      onContent(EMPTY);
      return;
    }
    const isOpen = shown.offers.some(({ place }) => place.id === pick);
    onContent({
      people: shown.people,
      target: shown.target,
      spots: isOpen
        ? shown.offers.map(({ place: { id, lat, lng } }) => ({
            id,
            lat,
            lng,
            picked: id === pick,
          }))
        : [],
    });
  }, [shown, pick, onContent]);

  // Someone who is already in was asked before: a reload picks it up again.
  useEffect(() => {
    if (isIn) session.locator.start();
    else session.locator.stop();
  }, [isIn, session]);
  useScreenOn(isIn);

  switch (shown.screen) {
    case "connecting":
      return <h1 className="waiting">Opening…</h1>;
    case "join":
      return (
        <JoinSheet
          roster={shown.roster}
          full={shown.full}
          refusal={shown.refusal}
          onJoin={({ name, mode }) => session.link.join(name, mode)}
          onRejoin={(memberId) => session.link.rejoin(memberId)}
        />
      );
    case "over":
      return (
        <Over
          reason={shown.reason}
          onRestart={onRestart}
          onRejoin={shown.reason === "left" ? onRejoin : null}
        />
      );
    case "meet":
      return (
        <>
          {!shown.online && (
            <p className="pill" role="status">
              Reconnecting…
            </p>
          )}
          {picked === null ? (
            <div
              ref={meeting}
              className="as-is"
              onClickCapture={(event) => {
                const held = (event.target as Element).closest(
                  '[aria-disabled="true"]',
                );
                if (!hasClosed && held === null) return;
                event.preventDefault();
                event.stopPropagation();
              }}
            >
              <MeetSheet
                view={shown}
                isRowHeld={hasClosed || isRowHeld}
                url={session.url}
                location={location}
                onSend={(message) => session.link.send(message)}
                onLocate={() => session.locator.start()}
                onPlaces={() => setPick(offers[0]?.place.id ?? null)}
              />
            </div>
          ) : (
            <PlacesSheet
              offers={offers}
              picked={picked}
              online={shown.online}
              onPick={setPick}
              onSuggest={() => {
                const { id: placeId, lat, lng } = picked.place;
                session.link.send({ t: "propose", lat, lng, placeId });
              }}
              onBack={() => setPick(null)}
            />
          )}
        </>
      );
  }
}

export function App() {
  const [address, setAddress] = useState<Address | "broken" | null>(() =>
    readAddress(window.location),
  );
  const [attempt, setAttempt] = useState(0);
  const [session, setSession] = useState<OpenSession | null>(null);
  const [content, setContent] = useState<SceneContent>(EMPTY);
  const [sheet, setSheet] = useState<HTMLElement | null>(null);
  const [starting, setStarting] = useState<
    "no" | "busy" | "failed" | "too-many"
  >("no");

  useEffect(() => {
    const read = () => setAddress(readAddress(window.location));
    window.addEventListener("popstate", read);
    window.addEventListener("hashchange", read);
    return () => {
      window.removeEventListener("popstate", read);
      window.removeEventListener("hashchange", read);
    };
  }, []);

  const code = address === null || address === "broken" ? null : address.code;
  const key = address === null || address === "broken" ? null : address.key;
  useEffect(() => {
    if (code === null || key === null) return;
    const opened = new OpenSession({ code, key });
    setSession(opened);
    opened.start();
    return () => {
      opened.stop();
      setSession(null);
      setContent(EMPTY);
    };
  }, [code, key, attempt]);

  // A shared link's first screen needs an answer from the session. On a slow
  // network the map would take the line from it.
  const [opened, setOpened] = useState(false);
  const onOpened = useCallback(() => setOpened(true), []);
  useEffect(() => {
    const timer = setTimeout(onOpened, code === null ? 0 : MAP_AT_LATEST_MS);
    return () => clearTimeout(timer);
  }, [code, onOpened]);

  const start = async (name: string, mode: TravelMode) => {
    setStarting("busy");
    const created = await createSession(name, mode);
    if (typeof created === "string") {
      setStarting(created);
      return;
    }
    setStarting("no");
    window.history.pushState(null, "", pathOf(created));
    setAddress(created);
  };
  const restart = useCallback(() => {
    window.history.pushState(null, "", "/");
    setAddress(null);
  }, []);
  const rejoin = useCallback(() => setAttempt((n) => n + 1), []);

  return (
    <>
      <MapStage wanted={opened} content={content} sheet={sheet} />
      <main className="sheet" ref={setSheet}>
        {address === null ? (
          <StartSheet
            busy={starting === "busy"}
            problem={
              starting === "failed" || starting === "too-many" ? starting : null
            }
            onStart={({ name, mode }) => void start(name, mode)}
          />
        ) : address === "broken" ? (
          <Over reason="broken" onRestart={restart} onRejoin={null} />
        ) : session === null ? (
          <h1 className="waiting">Opening…</h1>
        ) : (
          <SessionSheet
            key={attempt}
            session={session}
            onOpened={onOpened}
            onContent={setContent}
            onRestart={restart}
            onRejoin={rejoin}
          />
        )}
      </main>
    </>
  );
}
