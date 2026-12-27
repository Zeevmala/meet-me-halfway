/** One open session in this browser: the connection and the phone's location, wired to the real browser. */
import {
  Locator,
  type GeolocationPort,
  type LocationErrorCode,
} from "../location/locator";
import { pathOf, type Address } from "./address";
import { Link, type LinkPorts, type Saved } from "./link";
import type { TravelMode } from "./protocol";

const TOKEN_BYTES = 32;

const setTimer = (run: () => void, ms: number): number =>
  window.setTimeout(run, ms);
const clearTimer = (id: number): void => window.clearTimeout(id);

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/** Browser storage that can be full, blocked or cleared: losing it is never an error here. */
export const storage = {
  read(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  write(key: string, value: string | null): void {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      // The person can still take part; a reload will ask for their name.
    }
  },
};

const savedKey = ({ code, key }: Address): string =>
  `halfway.session.${code}.${key.slice(0, 6)}`;

function loadSaved(address: Address): Saved | null {
  try {
    const value: unknown = JSON.parse(
      storage.read(savedKey(address)) ?? "null",
    );
    return typeof value === "object" && value !== null && "token" in value
      ? (value as Saved)
      : null;
  } catch {
    return null;
  }
}

function browserPorts(address: Address): LinkPorts {
  const { code, key } = address;
  return {
    connect(events) {
      const socket = new WebSocket(
        `${location.origin.replace(/^http/, "ws")}/api/sessions/${code}/ws?k=${key}`,
      );
      socket.onmessage = ({ data }) => events.onMessage(String(data));
      socket.onclose = () => events.onClose();
      return {
        send(text) {
          if (socket.readyState === WebSocket.OPEN) socket.send(text);
        },
        close: () => socket.close(),
      };
    },
    async exists() {
      try {
        const { status } = await fetch(`/api/sessions/${code}?k=${key}`);
        return status === 204 ? true : status === 404 ? false : null;
      } catch {
        return null;
      }
    },
    now: () => Date.now(),
    setTimer,
    clearTimer,
    random: () => Math.random(),
    newToken,
    load: () => loadSaved(address),
    save: (saved) =>
      storage.write(savedKey(address), saved && JSON.stringify(saved)),
  };
}

const browserGeolocation: GeolocationPort = {
  watch(onFix, onError) {
    const id = navigator.geolocation.watchPosition(
      ({ coords }) =>
        onFix({
          lat: coords.latitude,
          lng: coords.longitude,
          accuracyM: coords.accuracy,
        }),
      ({ code }) => onError(code as LocationErrorCode),
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 30_000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  },
};

export class OpenSession {
  readonly link: Link;
  readonly locator: Locator;
  private readonly wake = () => {
    if (document.visibilityState !== "visible") {
      this.locator.hide();
      return;
    }
    this.link.wake();
    this.locator.wake();
  };

  constructor(readonly address: Address) {
    this.link = new Link(browserPorts(address));
    this.locator = new Locator({
      geolocation: browserGeolocation,
      now: () => Date.now(),
      setTimer,
      clearTimer,
      onPosition: (position) => this.link.position(position),
    });
  }

  get url(): string {
    return `${location.origin}${pathOf(this.address)}`;
  }

  start(): void {
    document.addEventListener("visibilitychange", this.wake);
    window.addEventListener("online", this.wake);
    window.addEventListener("offline", this.wake);
    window.addEventListener("pageshow", this.wake);
    this.link.start();
  }

  stop(): void {
    document.removeEventListener("visibilitychange", this.wake);
    window.removeEventListener("online", this.wake);
    window.removeEventListener("offline", this.wake);
    window.removeEventListener("pageshow", this.wake);
    this.locator.stop();
    this.link.stop();
  }
}

/**
 * Create a session with this person as its first member. The `join` is stored
 * before it is sent, like any other, so a lost reply can't make two of them.
 * Null when it could not be created.
 */
export async function createSession(
  name: string,
  mode: TravelMode,
): Promise<Address | null> {
  try {
    const response = await fetch("/api/sessions", { method: "POST" });
    if (response.status !== 201) return null;
    const { code, key } = (await response.json()) as Address;
    const token = newToken();
    const saved: Saved = { token, pending: { t: "join", token, name, mode } };
    storage.write(savedKey({ code, key }), JSON.stringify(saved));
    return { code, key };
  } catch {
    return null;
  }
}
