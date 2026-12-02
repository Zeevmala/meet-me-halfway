import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import { ServicesProvider } from "../../components/ServicesProvider";
import type { Services } from "../../lib/services";
import type { GraphPorts } from "./graph/ports";
import LiveMidpointPage from "./LiveMidpointPage";
import { ok } from "../../core/dag/result";

/**
 * The page while the map's chunk is still on its way.
 *
 * mapbox-gl is ~550 kB gzipped. The page imported the map statically, so that
 * download stood between the page chunk and everything a person reads first:
 * "Connecting…", the location error screens, the code to share. It is a lazy
 * import now, and this file holds it open — the mock below does not resolve
 * until a case says so — to show that nothing else waits for it.
 *
 * Its own file because a lazy import resolves once per module registry:
 * LiveMidpointPage.test.tsx has the map from its first render on.
 */
const mapChunk = vi.hoisted(() => {
  let deliver: () => void = () => {};
  const arrived = new Promise<void>((resolve) => {
    deliver = resolve;
  });
  return { arrived, deliver: () => deliver(), requested: 0 };
});
vi.mock("./components/LiveMap", async () => {
  mapChunk.requested++;
  await mapChunk.arrived;
  return { default: () => <div data-testid="live-map" /> };
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
const mockAuth = vi.fn();
vi.mock("../../hooks/useAuth", () => ({ useAuth: () => mockAuth() }));
vi.mock("../../hooks/useNetworkStatus", () => ({
  useNetworkStatus: () => ({ connectivity: "online" }),
}));
vi.mock("../../hooks/useServerTimeOffset", () => ({
  useServerTimeOffset: () => 0,
}));
const mockGeo = vi.fn();
vi.mock("./hooks/useLiveGeolocation", () => ({
  useLiveGeolocation: () => mockGeo(),
}));
const mockSession = vi.fn();
vi.mock("./hooks/useLiveSession", () => ({
  useLiveSession: () => mockSession(),
}));
vi.mock("./components/SessionBadge", () => ({
  default: () => <div data-testid="session-badge" />,
}));
vi.mock("./components/WaitingCard", () => ({
  default: () => <div data-testid="waiting-card" />,
}));
vi.mock("./components/MidpointCard", () => ({
  default: () => <div data-testid="midpoint-card" />,
}));

const testPorts: GraphPorts = {
  now: () => 0,
  schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
  cancel: () => {},
  searchVenues: vi.fn(),
  fetchRoute: vi.fn().mockResolvedValue(ok(null)),
  fetchMatrix: vi.fn(),
  writePresence: vi.fn().mockResolvedValue(ok(undefined)),
  placesEnabled: false,
  meetingEnabled: false,
};

const testServices = {
  config: {} as Services["config"],
  firebase: {} as Services["firebase"],
  graphPorts: testPorts,
  presence: { write: vi.fn(), remove: vi.fn() },
  requestSemaphore: {} as Services["requestSemaphore"],
} satisfies Services;

function geo(status = "watching") {
  return {
    status,
    position: status === "watching" ? { lat: 32.08, lng: 34.78 } : null,
    accuracy: 10,
    error: null,
    start: vi.fn(),
    stop: vi.fn(),
  };
}

function session(overrides: Record<string, unknown> = {}) {
  return {
    status: "ready",
    code: "ABC234",
    ownIndex: 0,
    ownName: "Me",
    participants: [],
    claimedSlots: 1,
    error: null,
    errorDetails: null,
    creatorUid: "test-uid",
    createSession: vi.fn().mockResolvedValue(ok("ABC234")),
    joinSession: vi.fn().mockResolvedValue(ok("ABC234")),
    setOwnName: vi.fn(),
    withdraw: vi.fn(),
    cleanup: vi.fn(),
    ...overrides,
  };
}

const PEER = {
  uid: "peer-1",
  position: { lat: 31.77, lng: 35.21 },
  accuracy: 15,
  lastSeen: 0,
  index: 1,
  name: null,
  meet: null,
};

async function renderPage() {
  const view = render(
    <ServicesProvider services={testServices}>
      <LiveMidpointPage />
    </ServicesProvider>,
  );
  // Let effects, the handshake and the import's microtasks all run: whatever
  // is missing after this is missing because the chunk has not arrived.
  await act(async () => {});
  return view;
}

beforeEach(() => {
  mockAuth.mockReturnValue({ status: "authenticated", uid: "test-uid" });
  mockGeo.mockReturnValue(geo());
  mockSession.mockReturnValue(session());
});

// In file order: the chunk is delivered by the last case, once.
describe("LiveMidpointPage — while the map chunk is on its way", () => {
  it("never asks for the map while signing in", async () => {
    mockAuth.mockReturnValue({ status: "loading" });

    await renderPage();

    expect(screen.getByText("live.connecting")).toBeTruthy();
    expect(mapChunk.requested).toBe(0);
  });

  it("never asks for the map on a location error screen", async () => {
    mockGeo.mockReturnValue(geo("denied"));

    await renderPage();

    expect(screen.getByText("live.geoDenied")).toBeTruthy();
    expect(screen.getByText("common.retry")).toBeTruthy();
    expect(mapChunk.requested).toBe(0);
  });

  it("says it is setting up", async () => {
    mockSession.mockReturnValue(
      session({ status: "connecting", code: null, ownIndex: null }),
    );

    await renderPage();

    expect(screen.getByText("live.creating")).toBeTruthy();
    expect(screen.queryByTestId("live-map")).toBeNull();
  });

  it("shows the session error", async () => {
    mockSession.mockReturnValue(
      session({ status: "error", code: null, error: "SESSION_NOT_FOUND" }),
    );

    await renderPage();

    expect(screen.getByText("live.sessionNotFound")).toBeTruthy();
    expect(screen.queryByTestId("live-map")).toBeNull();
  });

  it("shows the code and the waiting card", async () => {
    await renderPage();

    expect(screen.getByTestId("session-badge")).toBeTruthy();
    expect(screen.getByTestId("waiting-card")).toBeTruthy();
    expect(screen.queryByTestId("live-map")).toBeNull();
  });

  it("shows the trip", async () => {
    mockSession.mockReturnValue(
      session({ participants: [PEER], claimedSlots: 2 }),
    );

    await renderPage();

    expect(screen.getByTestId("midpoint-card")).toBeTruthy();
    expect(screen.queryByTestId("live-map")).toBeNull();
  });

  it("holds the map's place, then puts the map in it without moving anything", async () => {
    const { container } = await renderPage();
    const page = container.querySelector(".live-page");
    const topbar = container.querySelector(".live-topbar");
    const sheet = container.querySelector(".live-sheet");

    // The map's own box — absolutely placed, the page's background showing
    // through — and nothing a screen reader should stop on.
    const placeholder = container.querySelector(
      ".live-page > .live-map-container",
    );
    expect(placeholder).not.toBeNull();
    expect(placeholder?.getAttribute("aria-hidden")).toBe("true");
    expect(mapChunk.requested).toBe(1);

    await act(async () => {
      mapChunk.deliver();
      await mapChunk.arrived;
    });

    expect(await screen.findByTestId("live-map")).toBeTruthy();
    // The same overlay elements, not remounted: the measured insets stand.
    expect(container.querySelector(".live-page")).toBe(page);
    expect(container.querySelector(".live-topbar")).toBe(topbar);
    expect(container.querySelector(".live-sheet")).toBe(sheet);
    expect(screen.getByTestId("waiting-card")).toBeTruthy();
  });
});
