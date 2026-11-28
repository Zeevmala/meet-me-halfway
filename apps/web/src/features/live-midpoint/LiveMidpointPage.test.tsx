import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import type { ParticipantIndex } from "./lib/participant-config";
import { ServicesProvider } from "../../components/ServicesProvider";
import type { Services } from "../../lib/services";
import type { GraphPorts } from "./graph/ports";
import LiveMidpointPage from "./LiveMidpointPage";
import type { AwayParticipant, ParticipantInfo } from "./hooks/useLiveSession";
import type { StoredDestination } from "./lib/destination-rtdb";
import { ok, err } from "../../core/dag/result";
import { DEPARTED_THRESHOLD_MS } from "./graph/nodes";

// ── Mock i18next ──
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts) return `${key}:${JSON.stringify(opts)}`;
      return key;
    },
  }),
}));

// ── Mock useAuth ──
const mockAuth = vi.fn();
vi.mock("../../hooks/useAuth", () => ({
  useAuth: () => mockAuth(),
}));

// ── Mock useNetworkStatus ──
const mockNetworkStatus = vi.fn();
vi.mock("../../hooks/useNetworkStatus", () => ({
  useNetworkStatus: () => mockNetworkStatus(),
}));

// ── Mock useServerTimeOffset (an RTDB `.info` listener, like the above) ──
const mockServerTimeOffset = vi.fn();
vi.mock("../../hooks/useServerTimeOffset", () => ({
  useServerTimeOffset: () => mockServerTimeOffset(),
}));

// ── Mock useLiveGeolocation ──
const mockGeo = vi.fn();
vi.mock("./hooks/useLiveGeolocation", () => ({
  useLiveGeolocation: () => mockGeo(),
}));

// ── Mock useLiveSession ──
const mockSession = vi.fn();
vi.mock("./hooks/useLiveSession", () => ({
  useLiveSession: (_uid: string) => mockSession(),
}));

// ── Fake graph ports ──
// The page drives the real graph runtime; only its I/O seam is replaced, so
// these tests exercise the actual slots → midpoint → destination → routes
// derivation rather than a stubbed-out pipeline. Nothing is scheduled, so no
// timers leak between tests.
//
// These are *passed in* through ServicesProvider rather than installed with
// vi.mock, which is the point of the composition root: the page under test is
// the real one, wired to fakes, not a module graph rewritten underneath it.
const mockSearchVenues = vi.fn();
const mockFetchRoute = vi.fn();
const mockWritePresence = vi.fn().mockResolvedValue(ok(undefined));
const mockPresenceRemove = vi.fn();

const testPorts: GraphPorts = {
  now: () => 0,
  schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
  cancel: () => {},
  searchVenues: mockSearchVenues,
  fetchRoute: mockFetchRoute,
  fetchMatrix: vi.fn(),
  // The presence node publishes own location through this seam. Nothing here
  // schedules, so it is never actually driven — it exists so the fake satisfies
  // the same contract production does.
  writePresence: mockWritePresence,
  placesEnabled: false,
  meetingEnabled: false,
};

const testServices = {
  config: {} as Services["config"],
  firebase: {} as Services["firebase"],
  graphPorts: testPorts,
  // Session teardown needs the removal side, which is not a graph node.
  presence: { write: mockWritePresence, remove: mockPresenceRemove },
  // Off here: the page never touches the store itself, only what the session
  // hook (mocked below) reports of it.
  destination: null,
  requestSemaphore: {} as Services["requestSemaphore"],
} satisfies Services;

/** Render the page inside the injection boundary it now expects. */
function renderPage() {
  return render(
    <ServicesProvider services={testServices}>
      <LiveMidpointPage />
    </ServicesProvider>,
  );
}

// ── Mock LiveMap (avoid mapbox-gl in jsdom) ──
// Props are recorded so the referential-stability regression below can assert
// on exactly what the real LiveMap's effects key off.
interface RecordedMapProps {
  participants: unknown;
  routes: unknown;
  midpoint: unknown;
  venues: unknown;
  selectedVenue: unknown;
  insets: unknown;
}
const liveMapProps: RecordedMapProps[] = [];
vi.mock("./components/LiveMap", () => ({
  default: (props: RecordedMapProps) => {
    liveMapProps.push(props);
    return <div data-testid="live-map">Map</div>;
  },
}));

// ── Mock LanguageSwitcher ──
vi.mock("../../components/LanguageSwitcher", () => ({
  default: () => <div data-testid="lang-switcher">Lang</div>,
}));

// ── Mock SessionBadge ──
vi.mock("./components/SessionBadge", () => ({
  default: () => <div data-testid="session-badge">Badge</div>,
}));

// ── Mock WaitingCard ──
vi.mock("./components/WaitingCard", () => ({
  default: ({ code }: { code: string }) => (
    <div data-testid="waiting-card">{code}</div>
  ),
}));

// ── Mock MidpointCard ──
// Props are recorded: what the card is told — whose rows, which meeting point,
// what Navigate does — is the page's side of the contract.
interface RecordedCardProps {
  otherParticipants: { index: number }[];
  awayParticipants: { index: number; name: string | null }[];
  destination: { lat: number; lng: number };
  meetingBasis: string;
  onNavigate: () => void;
  onRecalculate: (() => void) | null;
}
const cardProps: RecordedCardProps[] = [];
const lastCard = () => cardProps[cardProps.length - 1]!;
vi.mock("./components/MidpointCard", () => ({
  default: (props: RecordedCardProps) => {
    cardProps.push(props);
    return <div data-testid="midpoint-card">MidpointCard</div>;
  },
}));

// ── Mock VenueListCard ──
vi.mock("./components/VenueListCard", () => ({
  default: () => <div data-testid="venue-list-card">VenueList</div>,
}));

// ── Mock session-code ──
vi.mock("./lib/session-code", () => ({
  normalizeCode: (c: string) => c.toUpperCase(),
  isValidCode: (c: string) => c.length === 6,
}));

// ── Default mock values ──
function defaultGeo() {
  return {
    status: "watching",
    position: { lat: 32.08, lng: 34.78 },
    accuracy: 10,
    error: null,
    start: vi.fn(),
    stop: vi.fn(),
  };
}

function defaultSession() {
  return {
    // Lifecycle only — waiting/connected/some_stale is the graph's to derive.
    status: "ready",
    code: "ABC123",
    ownIndex: 0,
    ownName: "Me",
    // Annotated: an untyped [] infers never[], which silently made every
    // roster fixture below unassignable — and the spread in the movement test
    // a spread of `never`.
    participants: [] as ParticipantInfo[],
    away: [] as AwayParticipant[],
    destination: null as StoredDestination | null,
    canStoreDestination: true,
    error: null,
    errorDetails: null,
    creatorUid: "test-uid",
    createSession: vi.fn().mockResolvedValue({ ok: true, value: "ABC123" }),
    joinSession: vi.fn().mockResolvedValue({ ok: true, value: "ABC123" }),
    setOwnName: vi.fn(),
    setDestination: vi.fn(),
    clearDestination: vi.fn(),
    withdraw: vi.fn(),
    cleanup: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  liveMapProps.length = 0;
  cardProps.length = 0;
  mockSearchVenues.mockResolvedValue({ ok: true, value: [] });
  mockFetchRoute.mockResolvedValue({ ok: true, value: null });
  mockAuth.mockReturnValue({ status: "authenticated", uid: "test-uid" });
  mockNetworkStatus.mockReturnValue({
    browserOnline: true,
    firebaseConnected: true,
    connectivity: "online",
  });
  mockServerTimeOffset.mockReturnValue(0);
  mockGeo.mockReturnValue(defaultGeo());
  mockSession.mockReturnValue(defaultSession());
  // Reset URL to no code
  vi.stubGlobal("location", { ...window.location, search: "" });
});

describe("LiveMidpointPage", () => {
  it("shows loading state when auth is loading", () => {
    mockAuth.mockReturnValue({ status: "loading" });

    renderPage();

    expect(screen.getByText("live.connecting")).toBeTruthy();
  });

  it("renders the session error panel when auth fails", () => {
    mockAuth.mockReturnValue({
      status: "error",
      code: "AUTH_STORAGE_BLOCKED",
      message: "auth/web-storage-unsupported: storage blocked",
    });

    renderPage();

    expect(screen.getByText("live.authStorageBlocked")).toBeTruthy();
    expect(screen.getByText("common.retry")).toBeTruthy();
    expect(
      screen.getByText("auth/web-storage-unsupported: storage blocked"),
    ).toBeTruthy();
  });

  it("shows geo denied error screen", () => {
    mockGeo.mockReturnValue({
      ...defaultGeo(),
      status: "denied",
      position: null,
    });

    renderPage();

    expect(screen.getByText("live.geoDenied")).toBeTruthy();
    expect(screen.getByText("live.geoDeniedInstructions")).toBeTruthy();
  });

  // Turning location off is turning sharing off: the last position must not
  // stay on everyone's map, and in the database, until the page closes.
  it("withdraws own presence when location is denied", () => {
    const session = defaultSession();
    mockSession.mockReturnValue(session);
    mockGeo.mockReturnValue({
      ...defaultGeo(),
      status: "denied",
      position: null,
    });

    renderPage();

    expect(session.withdraw).toHaveBeenCalled();
    expect(session.cleanup).not.toHaveBeenCalled();
  });

  it("keeps own presence through a transient location failure", () => {
    const session = defaultSession();
    mockSession.mockReturnValue(session);
    mockGeo.mockReturnValue({ ...defaultGeo(), status: "unavailable" });

    renderPage();

    expect(session.withdraw).not.toHaveBeenCalled();
  });

  it("shows geo unavailable error screen", () => {
    mockGeo.mockReturnValue({
      ...defaultGeo(),
      status: "unavailable",
      position: null,
    });

    renderPage();

    expect(screen.getByText("live.geoUnavailable")).toBeTruthy();
    expect(screen.getByText("live.geoUnavailableInstructions")).toBeTruthy();
  });

  // No location failure may be a dead end. Denied matters most: a phone with
  // its Location toggle off lands there, and only a request made inside a tap
  // lets Chrome offer to turn Location on.
  it.each([
    ["denied", "PERMISSION_DENIED: User denied Geolocation"],
    ["unavailable", "POSITION_UNAVAILABLE: Failed to request location updates"],
    ["error", "TIMEOUT: Timeout expired"],
  ] as const)(
    "geo %s screen: Try again restarts GPS, and the reason is visible",
    (status, error) => {
      const startFn = vi.fn();
      mockGeo.mockReturnValue({
        ...defaultGeo(),
        status,
        position: null,
        error,
        start: startFn,
      });

      renderPage();
      // The mount effect starts GPS once; the button must start it again.
      startFn.mockClear();
      fireEvent.click(screen.getByText("common.retry"));

      expect(startFn).toHaveBeenCalledTimes(1);
      // Open by default, so a screenshot says what actually failed.
      const reason = screen.getByText(error);
      expect(reason.closest("details")?.open).toBe(true);
    },
  );

  it("geo denied screen offers Reload, for WebKit's page-lifetime denial", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, search: "", reload });
    mockGeo.mockReturnValue({
      ...defaultGeo(),
      status: "denied",
      position: null,
    });

    renderPage();
    fireEvent.click(screen.getByText("app.reload"));

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each(["unavailable", "error"] as const)(
    "geo %s screen does not offer Reload",
    (status) => {
      mockGeo.mockReturnValue({ ...defaultGeo(), status, position: null });

      renderPage();

      expect(screen.queryByText("app.reload")).toBeNull();
    },
  );

  it("shows geo timeout error with retry button", () => {
    const startFn = vi.fn();
    mockGeo.mockReturnValue({
      ...defaultGeo(),
      status: "error",
      position: null,
      start: startFn,
    });

    renderPage();

    expect(screen.getByText("live.geoTimeout")).toBeTruthy();
    expect(screen.getByText("live.geoTimeoutInstructions")).toBeTruthy();

    const retryBtn = screen.getByText("common.retry");
    expect(retryBtn).toBeTruthy();

    fireEvent.click(retryBtn);
    expect(startFn).toHaveBeenCalled();
  });

  it("shows session not found error", () => {
    mockSession.mockReturnValue({
      ...defaultSession(),
      status: "error",
      error: "SESSION_NOT_FOUND",
    });

    renderPage();

    expect(screen.getByText("live.sessionNotFound")).toBeTruthy();
  });

  it("shows session full error", () => {
    mockSession.mockReturnValue({
      ...defaultSession(),
      status: "error",
      error: "SESSION_FULL",
    });

    renderPage();

    expect(screen.getByText("live.sessionFull")).toBeTruthy();
  });

  it("shows session expired error", () => {
    mockSession.mockReturnValue({
      ...defaultSession(),
      status: "error",
      error: "SESSION_EXPIRED",
    });

    renderPage();

    expect(screen.getByText("live.sessionExpired")).toBeTruthy();
  });

  it("shows waiting card when session is waiting", () => {
    renderPage();

    expect(screen.getByTestId("waiting-card")).toBeTruthy();
    expect(screen.getByTestId("session-badge")).toBeTruthy();
  });

  // Dropped as "no code", a mangled ?code= started a new session in place of
  // the one the link named. The join validates it, so it has to receive it.
  it("hands a mangled link's code to the join rather than creating a session", () => {
    vi.stubGlobal("location", { ...window.location, search: "?code=!!bad" });
    const session = defaultSession();
    mockSession.mockReturnValue(session);

    renderPage();

    expect(session.joinSession).toHaveBeenCalledWith(
      "!!BAD",
      expect.any(AbortSignal),
    );
    expect(session.createSession).not.toHaveBeenCalled();
  });

  // `pagehide` and `beforeunload` announce a departure the page does not
  // always make. They used to stop GPS and detach the session listener, which
  // nothing restarted: the page lived on, deaf, and everyone else aged out of
  // it two minutes later.
  it.each(["pagehide", "beforeunload"])(
    "on %s takes own position down and nothing else",
    (type) => {
      const geo = defaultGeo();
      const session = defaultSession();
      mockGeo.mockReturnValue(geo);
      mockSession.mockReturnValue(session);
      renderPage();

      window.dispatchEvent(new Event(type));

      expect(session.withdraw).toHaveBeenCalledTimes(1);
      expect(session.cleanup).not.toHaveBeenCalled();
      expect(geo.stop).not.toHaveBeenCalled();
    },
  );

  // Frozen into the back/forward cache, the page comes back with its socket
  // closed and its GPS watch suspended.
  it("reloads when the page is restored from the back/forward cache", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, search: "", reload });
    renderPage();

    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: false }),
    );
    expect(reload).not.toHaveBeenCalled();

    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
    expect(reload).toHaveBeenCalledTimes(1);
  });

  // The graph knew own location was not getting through, and nothing said
  // so: the others watched this participant go stale while this screen
  // looked fine.
  it("says so when own location is not reaching the others", async () => {
    vi.useFakeTimers();
    try {
      const failing: GraphPorts = {
        ...testPorts,
        now: () => Date.now(),
        schedule: (fn, ms) => setTimeout(fn, ms),
        cancel: (id) => clearTimeout(id),
        writePresence: vi
          .fn()
          .mockResolvedValue(err({ kind: "DENIED", detail: "denied" })),
      };
      render(
        <ServicesProvider services={{ ...testServices, graphPorts: failing }}>
          <LiveMidpointPage />
        </ServicesProvider>,
      );
      expect(screen.queryByText("live.presenceFailed")).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(screen.getByText("live.presenceFailed")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows offline banner when network is offline", () => {
    mockNetworkStatus.mockReturnValue({
      browserOnline: false,
      firebaseConnected: false,
      connectivity: "offline",
    });

    renderPage();

    expect(screen.getByRole("status").textContent).toContain("app.offline");
  });

  // The iPhone in the bug report was told "You are offline" while the map
  // loaded its tiles: the network was fine, the database was not reachable.
  it("says the server cannot be reached, not that the device is offline", () => {
    mockNetworkStatus.mockReturnValue({
      browserOnline: true,
      firebaseConnected: false,
      connectivity: "unreachable",
    });

    renderPage();

    expect(screen.getByRole("status").textContent).toContain(
      "app.serverUnreachable",
    );
    expect(screen.queryByText("app.offline")).toBeNull();
  });

  it("shows no connectivity banner while connected", () => {
    renderPage();

    expect(screen.queryByText("app.offline")).toBeNull();
    expect(screen.queryByText("app.serverUnreachable")).toBeNull();
  });

  it("renders waiting card (with share UI) whenever a code exists, even mid-creation", () => {
    // Regression: previously, phase === "creating" with a code rendered no card
    // at all, so the share button silently disappeared. The fix makes WaitingCard
    // the fallback whenever code is set and the connected MidpointCard can't render.
    mockSession.mockReturnValue({
      ...defaultSession(),
      status: "connecting",
      code: "ABC123",
    });

    renderPage();

    expect(screen.getByTestId("waiting-card")).toBeTruthy();
  });

  // The hook holds the code back until the database has the session, so this
  // is what a creator sees until then — a status, and nothing to share.
  it("says it is setting up, with nothing to share, while a create is pending", () => {
    mockSession.mockReturnValue({
      ...defaultSession(),
      status: "connecting",
      code: null,
      ownIndex: null,
    });

    renderPage();

    expect(screen.getByRole("status").textContent).toBe("live.creating");
    expect(screen.queryByTestId("waiting-card")).toBeNull();
    expect(screen.queryByTestId("session-badge")).toBeNull();
  });

  // A joiner whose handshake had not finished used to look at a bare map — for
  // good, on the devices that could not connect.
  it("says it is connecting while a join is pending", () => {
    vi.stubGlobal("location", { ...window.location, search: "?code=ABC234" });
    mockSession.mockReturnValue({
      ...defaultSession(),
      status: "connecting",
      code: null,
      ownIndex: null,
    });

    renderPage();

    expect(screen.getByRole("status").textContent).toBe("live.connecting");
    expect(screen.queryByTestId("waiting-card")).toBeNull();
  });

  it("drops the status once the session is ready", () => {
    renderPage();

    expect(screen.queryByText("live.creating")).toBeNull();
    expect(screen.getByTestId("waiting-card")).toBeTruthy();
  });

  it("falls back to waiting card when connected but no peer positions yet", () => {
    // phase === "connected" can briefly coexist with empty participants during
    // reconnect or a peer leaving, leaving midpoint null. WaitingCard should
    // still render so the share button is reachable.
    mockSession.mockReturnValue({
      ...defaultSession(),
      status: "ready",
      participants: [],
    });

    renderPage();

    expect(screen.getByTestId("waiting-card")).toBeTruthy();
    expect(screen.queryByTestId("midpoint-card")).toBeNull();
  });

  it("shows connected state with multiple participants", () => {
    mockSession.mockReturnValue({
      ...defaultSession(),
      status: "ready",
      participants: [
        {
          uid: "p1",
          position: { lat: 31.77, lng: 35.21 },
          accuracy: 15,
          lastSeen: Date.now(),
          index: 1,
          name: null,
        },
        {
          uid: "p2",
          position: { lat: 32.79, lng: 34.99 },
          accuracy: 20,
          lastSeen: Date.now(),
          index: 2,
          name: null,
        },
      ],
    });

    renderPage();

    expect(screen.getByTestId("midpoint-card")).toBeTruthy();
  });

  // Peers' `lastSeen` is server-stamped; the graph can only judge it against
  // server time if the page hands it the offset, which RTDB reports after
  // connecting — here, one that puts the server two minutes ahead.
  it("judges peers against the server's clock once its offset is known", () => {
    mockSession.mockReturnValue({
      ...defaultSession(),
      participants: [
        {
          uid: "p1",
          position: { lat: 31.77, lng: 35.21 },
          accuracy: 15,
          lastSeen: 0, // the test ports' clock reads 0 too
          index: 1,
          name: null,
        },
      ],
    });
    const { rerender } = renderPage();
    expect(screen.getByTestId("midpoint-card")).toBeTruthy();

    expect(lastCard().meetingBasis).toBe("distance");

    mockServerTimeOffset.mockReturnValue(DEPARTED_THRESHOLD_MS);
    rerender(
      <ServicesProvider services={testServices}>
        <LiveMidpointPage />
      </ServicesProvider>,
    );

    // Departed by the server's clock: no longer counted, so the meeting point
    // is the one being held rather than a centroid of the two.
    expect(lastCard().meetingBasis).toBe("held");
  });
});

/**
 * The other person leaving the app deletes their position, and the page used
 * to answer that with "Waiting for others to join": no midpoint, no routes, no
 * card, about someone who had joined and was on their way.
 */
describe("LiveMidpointPage — a session that survives people leaving the app", () => {
  const PEER: ParticipantInfo = {
    uid: "p1",
    position: { lat: 31.77, lng: 35.21 },
    accuracy: 15,
    lastSeen: 0,
    index: 1,
    name: "Dana",
    meet: null,
  };
  const STORED = { lat: 31.9, lng: 34.95 };

  function rerenderWith(
    rerender: ReturnType<typeof renderPage>["rerender"],
    session: ReturnType<typeof defaultSession>,
  ) {
    mockSession.mockReturnValue(session);
    rerender(
      <ServicesProvider services={testServices}>
        <LiveMidpointPage />
      </ServicesProvider>,
    );
  }

  it("keeps the card, the meeting point and their row when the only other person goes", () => {
    mockSession.mockReturnValue({ ...defaultSession(), participants: [PEER] });
    const { rerender } = renderPage();
    const shown = lastCard().destination;

    rerenderWith(rerender, {
      ...defaultSession(),
      participants: [],
      away: [{ index: 1, name: "Dana" }],
    });

    expect(screen.getByTestId("midpoint-card")).toBeTruthy();
    expect(screen.queryByTestId("waiting-card")).toBeNull();
    expect(lastCard().destination).toEqual(shown);
    expect(lastCard().meetingBasis).toBe("held");
    expect(lastCard().otherParticipants).toEqual([]);
    expect(lastCard().awayParticipants).toEqual([{ index: 1, name: "Dana" }]);
    // And the map still has somewhere to point at.
    expect(liveMapProps[liveMapProps.length - 1]?.midpoint).toEqual(shown);
  });

  it("still waits for others when nobody has ever been here", () => {
    renderPage();

    expect(screen.getByTestId("waiting-card")).toBeTruthy();
    expect(screen.queryByTestId("midpoint-card")).toBeNull();
  });

  it("shows a stored destination to someone alone in the session", () => {
    mockSession.mockReturnValue({
      ...defaultSession(),
      destination: { point: STORED, by: 1 },
    });
    renderPage();

    expect(screen.getByTestId("midpoint-card")).toBeTruthy();
    expect(lastCard().destination).toEqual(STORED);
    expect(lastCard().meetingBasis).toBe("stored");
  });

  describe("Navigate", () => {
    it("stores the destination this device shows, the first time", () => {
      const session = { ...defaultSession(), participants: [PEER] };
      mockSession.mockReturnValue(session);
      renderPage();

      act(() => lastCard().onNavigate());

      expect(session.setDestination).toHaveBeenCalledTimes(1);
      expect(session.setDestination).toHaveBeenCalledWith(
        lastCard().destination,
      );
    });

    it("writes nothing when that is already what the session stored", () => {
      const session = {
        ...defaultSession(),
        participants: [PEER],
        destination: { point: STORED, by: 1 as ParticipantIndex },
      };
      mockSession.mockReturnValue(session);
      renderPage();

      act(() => lastCard().onNavigate());

      expect(session.setDestination).not.toHaveBeenCalled();
    });

    it("stores a held point too: setting off alone is still setting off", () => {
      mockSession.mockReturnValue({
        ...defaultSession(),
        participants: [PEER],
      });
      const { rerender } = renderPage();
      const alone = { ...defaultSession(), participants: [] };
      rerenderWith(rerender, alone);

      act(() => lastCard().onNavigate());

      expect(alone.setDestination).toHaveBeenCalledWith(lastCard().destination);
    });

    it("writes nothing when the feature is off", () => {
      const session = {
        ...defaultSession(),
        participants: [PEER],
        canStoreDestination: false,
      };
      mockSession.mockReturnValue(session);
      renderPage();

      act(() => lastCard().onNavigate());

      expect(session.setDestination).not.toHaveBeenCalled();
    });

    // The card is memoised; a handler rebuilt on every GPS fix would
    // re-render it for nothing.
    it("hands the card one handler for the life of the page", () => {
      mockSession.mockReturnValue({
        ...defaultSession(),
        participants: [PEER],
      });
      const { rerender } = renderPage();
      const first = lastCard().onNavigate;

      mockGeo.mockReturnValue({
        ...defaultGeo(),
        position: { lat: 32.09, lng: 34.79 },
      });
      rerenderWith(rerender, { ...defaultSession(), participants: [PEER] });

      expect(lastCard().onNavigate).toBe(first);
    });
  });

  // A pick is per device; over a stored destination it would route this
  // phone somewhere the others are not going.
  it("offers no venue list over a stored destination", async () => {
    const withPlaces = {
      ...testServices,
      graphPorts: { ...testPorts, placesEnabled: true },
    };
    mockSession.mockReturnValue({ ...defaultSession(), participants: [PEER] });
    const { rerender } = render(
      <ServicesProvider services={withPlaces}>
        <LiveMidpointPage />
      </ServicesProvider>,
    );
    expect(await screen.findByTestId("venue-list-card")).toBeTruthy();

    mockSession.mockReturnValue({
      ...defaultSession(),
      participants: [PEER],
      destination: { point: STORED, by: 1 },
    });
    rerender(
      <ServicesProvider services={withPlaces}>
        <LiveMidpointPage />
      </ServicesProvider>,
    );

    expect(screen.queryByTestId("venue-list-card")).toBeNull();
    expect(screen.getByTestId("midpoint-card")).toBeTruthy();
  });

  describe("Recalculate", () => {
    it("is offered for a stored destination while someone else is here", () => {
      const session = {
        ...defaultSession(),
        participants: [PEER],
        destination: { point: STORED, by: 1 as ParticipantIndex },
      };
      mockSession.mockReturnValue(session);
      renderPage();

      act(() => lastCard().onRecalculate?.());

      expect(session.clearDestination).toHaveBeenCalledTimes(1);
    });

    it("is not offered alone: there is nobody to recalculate from", () => {
      mockSession.mockReturnValue({
        ...defaultSession(),
        destination: { point: STORED, by: 1 },
      });
      renderPage();

      expect(lastCard().onRecalculate).toBeNull();
    });

    it("is not offered for a live midpoint", () => {
      mockSession.mockReturnValue({
        ...defaultSession(),
        participants: [PEER],
      });
      renderPage();

      expect(lastCard().onRecalculate).toBeNull();
    });
  });
});

describe("LiveMidpointPage — render-path stability", () => {
  /** One RTDB heartbeat: same roster, brand-new array and objects. */
  function roster(): ReturnType<typeof defaultSession>["participants"] {
    return [
      {
        uid: "peer-1",
        index: 1 as ParticipantIndex,
        position: { lat: 32.09, lng: 34.79 },
        accuracy: 12,
        lastSeen: Date.now(),
        name: "Peer",
        meet: null,
      },
    ];
  }

  it("keeps LiveMap's props referentially stable across an unchanged heartbeat", () => {
    mockSession.mockReturnValue({
      ...defaultSession(),
      status: "ready",
      participants: roster(),
    });

    const { rerender } = renderPage();
    const before = liveMapProps.length;
    expect(before).toBeGreaterThan(0);
    const first = liveMapProps[before - 1];

    // RTDB hands over a fresh array on every heartbeat. The slot vector is
    // compared element-wise, so the graph's snapshot does not change — and the
    // page's projections must not either. Rebuilding them in the render body
    // handed LiveMap new arrays every second, re-running setData on five route
    // sources for geometry that had not moved.
    mockSession.mockReturnValue({
      ...defaultSession(),
      status: "ready",
      participants: roster(),
    });
    rerender(
      <ServicesProvider services={testServices}>
        <LiveMidpointPage />
      </ServicesProvider>,
    );

    expect(liveMapProps.length).toBeGreaterThan(before);
    const second = liveMapProps[liveMapProps.length - 1];

    expect(second.participants).toBe(first.participants);
    expect(second.routes).toBe(first.routes);
    expect(second.midpoint).toBe(first.midpoint);
    expect(second.venues).toBe(first.venues);
    // The overlays' footprint changes only when the layout does; a fresh
    // object per render would refit the map on every heartbeat.
    expect(second.insets).toBe(first.insets);
  });

  it("hands LiveMap new projections when the roster actually changes", () => {
    mockSession.mockReturnValue({
      ...defaultSession(),
      status: "ready",
      participants: roster(),
    });

    const { rerender } = renderPage();
    const first = liveMapProps[liveMapProps.length - 1];

    const moved = roster();
    moved[0] = { ...moved[0], position: { lat: 32.2, lng: 34.9 } };
    mockSession.mockReturnValue({
      ...defaultSession(),
      status: "ready",
      participants: moved,
    });
    rerender(
      <ServicesProvider services={testServices}>
        <LiveMidpointPage />
      </ServicesProvider>,
    );

    const second = liveMapProps[liveMapProps.length - 1];
    expect(second.participants).not.toBe(first.participants);
  });
});
