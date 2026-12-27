/**
 * Where this phone is, and when that is worth telling the session.
 *
 * CRS: WGS84 (EPSG:4326) decimal degrees, as the browser gives them.
 */
import { distanceM } from "../../../session/src/core/geo";
import type { Position } from "../session/link";

export type LocationState =
  | "off"
  /** Asked, and no answer yet: the browser's question may be on the screen. */
  | "asking"
  | "on"
  | "denied"
  | "unavailable";

/** The browser's error codes: 1 refused, 2 not available, 3 took too long. */
export type LocationErrorCode = 1 | 2 | 3;

export interface GeolocationPort {
  /** Start watching. Returns the way to stop. */
  watch(
    onFix: (position: Position) => void,
    onError: (code: LocationErrorCode) => void,
  ): () => void;
}

export interface LocatorPorts {
  readonly geolocation: GeolocationPort;
  now(): number;
  setTimer(run: () => void, ms: number): number;
  clearTimer(id: number): void;
  onPosition(position: Position): void;
}

const MOVED_M = 10;
const REPEAT_MS = 30_000;

export class Locator {
  private state: LocationState = "off";
  private readonly listeners = new Set<() => void>();
  private unwatch: (() => void) | null = null;
  private latest: Position | null = null;
  private sent: Position | null = null;
  private repeatTimer: number | null = null;

  constructor(private readonly ports: LocatorPorts) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getState = (): LocationState => this.state;

  /** Ask for the location. Call it from a tap, so the browser's question has a reason. */
  start(): void {
    if (this.unwatch !== null) return;
    this.become("asking");
    let refused = false;
    const unwatch = this.ports.geolocation.watch(
      (position) => this.fix(position),
      (code) => {
        if (code === 1) {
          refused = true;
          this.release();
          this.become("denied");
        } else {
          this.clearRepeat();
          this.latest = null;
          this.become("unavailable");
        }
      },
    );
    if (refused) unwatch();
    else this.unwatch = unwatch;
  }

  stop(): void {
    this.release();
    this.become("off");
  }

  private release(): void {
    this.unwatch?.();
    this.unwatch = null;
    this.latest = null;
    this.sent = null;
    this.clearRepeat();
  }

  private fix(position: Position): void {
    this.latest = position;
    this.become("on");
    const { sent } = this;
    if (
      sent === null ||
      this.repeatTimer === null ||
      distanceM(sent, position) >= MOVED_M ||
      position.accuracyM < sent.accuracyM / 2
    ) {
      this.tell(position);
    }
  }

  private tell(position: Position): void {
    this.sent = position;
    this.clearRepeat();
    // Repeated while the phone is still, so that "last seen" stays true.
    this.repeatTimer = this.ports.setTimer(() => {
      this.repeatTimer = null;
      if (this.latest !== null) this.tell(this.latest);
    }, REPEAT_MS);
    this.ports.onPosition(position);
  }

  private clearRepeat(): void {
    if (this.repeatTimer !== null) this.ports.clearTimer(this.repeatTimer);
    this.repeatTimer = null;
  }

  private become(state: LocationState): void {
    if (state === this.state) return;
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}
