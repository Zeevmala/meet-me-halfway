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
    phone.fix(north(5));
    phone.fix(north(11));
    expect(sent).toEqual([HOME, north(11)]);
    expect(states).toEqual(["asking", "on"]);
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

  it("lets go of everything when stopped", () => {
    locator.start();
    phone.fix(HOME);
    locator.stop();
    expect(watches).toBe(0);
    expect(clock.pending).toBe(0);
    expect(locator.getState()).toBe("off");
  });
});
