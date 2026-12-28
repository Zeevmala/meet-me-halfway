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
/** The least time between two places sent because the phone moved. */
const MOVING_MS = 3000;
const REPEAT_MS = 30_000;
/** Back from another app, the watch usually goes on by itself. If it says nothing for this long, start it afresh. */
const STALLED_MS = 10_000;

export class Locator {
  private state: LocationState = "off";
  private readonly listeners = new Set<() => void>();
  private unwatch: (() => void) | null = null;
  private latest: Position | null = null;
  private sent: Position | null = null;
  private sentAt = 0;
  private hidden = false;
  private repeatTimer: number | null = null;
  private stalledTimer: number | null = null;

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
    this.watch();
  }

  /**
   * The page is out of sight. A browser gives it no new place now, though its
   * timers may run on for minutes, and the old place must not be sent as if
   * the person were still there.
   */
  hide(): void {
    this.hidden = true;
    this.clearTimers();
  }

  /**
   * The page is visible again. The last place may be from before the drive, so
   * it isn't repeated: the next fix is sent whatever the distance.
   */
  wake(): void {
    this.hidden = false;
    if (this.unwatch === null || this.state === "asking") return;
    this.sent = null;
    this.latest = null;
    this.clearTimers();
    this.stalledTimer = this.ports.setTimer(() => {
      this.stalledTimer = null;
      this.unwatch?.();
      this.unwatch = null;
      this.watch();
    }, STALLED_MS);
  }

  private watch(): void {
    let refused = false;
    const unwatch = this.ports.geolocation.watch(
      (position) => this.fix(position),
      (code) => {
        if (code === 1) {
          refused = true;
          this.release();
          this.become("denied");
        } else {
          this.clearTimers();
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
    this.clearTimers();
  }

  private fix(position: Position): void {
    this.latest = position;
    this.become("on");
    const { sent } = this;
    const age = this.ports.now() - this.sentAt;
    if (
      sent === null ||
      // Without a timer nothing repeats it, so this is the time to.
      (this.repeatTimer === null && (!this.hidden || age >= REPEAT_MS)) ||
      position.accuracyM < sent.accuracyM / 2
    ) {
      this.tell(position);
    } else if (distanceM(sent, position) >= MOVED_M) {
      if (age >= MOVING_MS) this.tell(position);
      else this.tellLatestIn(MOVING_MS - age);
    }
  }

  private tell(position: Position): void {
    this.sent = position;
    this.sentAt = this.ports.now();
    // Repeated while the phone is still, so that "last seen" stays true.
    this.tellLatestIn(REPEAT_MS);
    this.ports.onPosition(position);
  }

  private tellLatestIn(ms: number): void {
    this.clearTimers();
    if (this.hidden) return;
    this.repeatTimer = this.ports.setTimer(() => {
      this.repeatTimer = null;
      if (this.latest !== null) this.tell(this.latest);
    }, ms);
  }

  private clearTimers(): void {
    for (const timer of [this.repeatTimer, this.stalledTimer]) {
      if (timer !== null) this.ports.clearTimer(timer);
    }
    this.repeatTimer = null;
    this.stalledTimer = null;
  }

  private become(state: LocationState): void {
    if (state === this.state) return;
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}
