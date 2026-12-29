import { beforeEach, describe, expect, it } from "vitest";
import {
  Locator,
  type GeolocationPort,
  type LocationState,
} from "../src/location/locator";
import type { Position } from "../src/session/link";
import { ManualClock } from "./server";

const HOME: Position = { lat: 32.0853, lng: 34.7818, accuracyM: 12 };
// CRS: one degree of latitude is about 111.2 km on WGS84.
const north = (metres: number): Position => ({
  ...HOME,
  lat: HOME.lat + metres / 111_195,
});

let clock: ManualClock;
let sent: Position[];
let states: LocationState[];
let watches: number;
let phone: {
  fix(position: Position): void;
  fail(code: 1 | 2 | 3): void;
};
let locator: Locator;

beforeEach(() => {
  clock = new ManualClock();
  sent = [];
  states = [];
  watches = 0;
  const geolocation: GeolocationPort = {
    watch(onFix, onError) {
      watches += 1;
      phone = { fix: onFix, fail: onError };
      return () => (watches -= 1);
    },
  };
  locator = new Locator({
    geolocation,
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onPosition: (position) => sent.push(position),
  });
  locator.subscribe(() => states.push(locator.getState()));
});

describe("the phone's location", () => {
  it("is not asked for until it is wanted", () => {
    expect(watches).toBe(0);
    expect(locator.getState()).toBe("off");
    locator.start();
    locator.start();
    expect(watches).toBe(1);
    expect(locator.getState()).toBe("asking");
  });

  it("is sent when it moved ten metres, not for less", () => {
    locator.start();
    phone.fix(HOME);
    clock.advance(5000);
    phone.fix(north(5));
    phone.fix(north(11));
    expect(sent).toEqual([HOME, north(11)]);
    expect(states).toEqual(["asking", "on"]);
  });

  it("is sent every three seconds at most on the move, and the newest one always goes", () => {
    locator.start();
    for (let second = 0; second <= 10; second++) {
      phone.fix(north(second * 25));
      clock.advance(1000);
    }
    expect(sent.length).toBeLessThanOrEqual(5);
    clock.advance(3000);
    expect(sent.at(-1)).toEqual(north(250));
  });

  it("is not repeated from a page nobody sees, whose timers still run", () => {
    locator.start();
    phone.fix(HOME);
    locator.hide();
    clock.advance(5 * 60_000);
    expect(sent).toEqual([HOME]);
    locator.wake();
    phone.fix(north(1));
    clock.advance(30_000);
    expect(sent).toHaveLength(3);
  });

  it("is sent no more often from a page nobody sees, and not every few seconds when still", () => {
    locator.start();
    phone.fix(HOME);
    locator.hide();
    for (let second = 0; second <= 10; second++) {
      phone.fix(north(second * 25));
      clock.advance(1000);
    }
    expect(sent.length).toBeGreaterThanOrEqual(3);
    expect(sent.length).toBeLessThanOrEqual(5);
    const moving = sent.length;
    for (let second = 0; second < 20; second++) {
      phone.fix(sent.at(-1) ?? HOME);
      clock.advance(1000);
    }
    expect(sent).toHaveLength(moving);
  });

  it("is sent again every half minute while the phone is still", () => {
    locator.start();
    phone.fix(HOME);
    phone.fix(north(3));
    clock.advance(30_000);
    expect(sent).toEqual([HOME, north(3)]);
    clock.advance(60_000);
    expect(sent).toHaveLength(4);
  });

  it("is sent when it became much more exact without moving", () => {
    locator.start();
    phone.fix({ ...HOME, accuracyM: 2000 });
    phone.fix(HOME);
    expect(sent).toHaveLength(2);
  });

  it("says when it was refused, and can be asked for again", () => {
    locator.start();
    phone.fail(1);
    expect(locator.getState()).toBe("denied");
    expect(watches).toBe(0);
    locator.start();
    expect(locator.getState()).toBe("asking");
    phone.fix(HOME);
    expect(locator.getState()).toBe("on");
  });

  it("says when the phone can't find itself, and recovers", () => {
    locator.start();
    phone.fail(2);
    expect(locator.getState()).toBe("unavailable");
    expect(watches).toBe(1);
    phone.fix(HOME);
    expect(locator.getState()).toBe("on");
  });

  it("stops repeating an old position once the phone has lost it", () => {
    locator.start();
    phone.fix(HOME);
    phone.fail(2);
    clock.advance(120_000);
    expect(sent).toHaveLength(1);
  });

  it("is sent at once after the page was away, and never the place from before", () => {
    locator.start();
    phone.fix(HOME);
    locator.wake();
    clock.advance(9000);
    expect(sent).toEqual([HOME]);
    phone.fix(north(2));
    expect(sent).toEqual([HOME, north(2)]);
    clock.advance(30_000);
    expect(sent).toHaveLength(3);
  });

  it("starts a watch afresh that went quiet while the page was away", () => {
    locator.start();
    phone.fix(HOME);
    const before = phone;
    locator.wake();
    clock.advance(10_000);
    expect(watches).toBe(1);
    expect(phone).not.toBe(before);
    expect(states).toEqual(["asking", "on"]);
    phone.fix(HOME);
    expect(sent).toHaveLength(2);
  });

  it("leaves the browser's question alone while it is on the screen", () => {
    locator.start();
    const before = phone;
    locator.wake();
    clock.advance(20_000);
    expect(phone).toBe(before);
  });

  it("lets go of everything when stopped", () => {
    locator.start();
    phone.fix(HOME);
    locator.stop();
    expect(watches).toBe(0);
    expect(clock.pending).toBe(0);
    expect(locator.getState()).toBe("off");
  });
});
