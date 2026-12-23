import { describe, expect, it } from "vitest";
import { generateCode, isValidCode } from "../../src/core/session-code";

describe("session codes", () => {
  it("generates six characters from the unambiguous alphabet", () => {
    for (let i = 0; i < 200; i++) {
      const code = generateCode();
      expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
      expect(isValidCode(code)).toBe(true);
    }
  });

  it("refuses what the generator could not produce", () => {
    for (const code of [
      "",
      "ABCDE",
      "ABCDEFG",
      "abcdef",
      "ABCDE0",
      "ABCDEI",
      "ABC EF",
    ]) {
      expect(isValidCode(code), code).toBe(false);
    }
  });
});
