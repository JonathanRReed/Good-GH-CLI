import { describe, expect, it } from "bun:test";
import { closestMatch } from "../src/utils/suggest.ts";

describe("closestMatch", () => {
  const ggh = ["pr", "status", "commit", "checkout", "triage", "stack"];

  it("finds near misses", () => {
    expect(closestMatch("prr", ggh)).toBe("pr");
    expect(closestMatch("sttaus", ggh)).toBe("status");
    expect(closestMatch("traige", ggh)).toBe("triage");
  });

  it("returns null when nothing is close", () => {
    expect(closestMatch("xyzzy", ggh)).toBeNull();
    expect(closestMatch("rev-parse", ggh)).toBeNull();
  });

  it("ignores single letters and case", () => {
    expect(closestMatch("s", ggh)).toBeNull();
    expect(closestMatch("PRR", ggh)).toBe("pr");
  });

  it("gives short words less slack", () => {
    // distance 2 on a 3-letter word is a different word, not a typo
    expect(closestMatch("pxz", ["pr", "ps", "am"])).toBeNull();
  });
});
