import { describe, expect, it } from "vitest";
import { Allowance } from "../../src/core/allowance";
import { visitorOf } from "../../src/core/visitor";

describe("Allowance", () => {
  const rate = { burst: 3, perSecond: 0.5 };

  it("gives a burst, then one at the steady rate", () => {
    const allowance = new Allowance(rate, 0);
    expect([0, 0, 0, 0].map((at) => allowance.take(at))).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(allowance.wait(0)).toBe(2000);
    expect(allowance.take(1999)).toBe(false);
    expect(allowance.take(2000)).toBe(true);
    expect(allowance.take(2000)).toBe(false);
  });

  it("never saves up more than one burst", () => {
    const allowance = new Allowance(rate, 0);
    const later = 60 * 60 * 1000;
    const taken = [1, 2, 3, 4].filter(() => allowance.take(later));
    expect(taken).toHaveLength(3);
  });

  it("neither gives nor takes when the clock is set back", () => {
    const allowance = new Allowance(rate, 10_000);
    allowance.take(10_000);
    expect(allowance.take(0)).toBe(true);
    expect(allowance.take(0)).toBe(true);
    expect(allowance.take(0)).toBe(false);
    expect(allowance.take(2000)).toBe(true);
  });
});

describe("visitorOf", () => {
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["::ffff:203.0.113.7", "203.0.113.7"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2"],
    ["2001:db8:1:2:ffff::9", "2001:db8:1:2"],
    ["2001:0DB8:0001:0002::", "2001:db8:1:2"],
    ["2001:db8::1", "2001:db8:0:0"],
  ])("counts %s as %s", (address, visitor) => {
    expect(visitorOf(address)).toBe(visitor);
  });

  it.each([null, "", "127.0.0.1", "::1", "::ffff:127.0.0.1"])(
    "is nobody for this machine: %s",
    (address) => {
      expect(visitorOf(address)).toBeNull();
    },
  );
});
