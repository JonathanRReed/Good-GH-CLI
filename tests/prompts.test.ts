import { describe, expect, it } from "bun:test";
import { visibleWindow } from "../src/utils/prompts.ts";

/**
 * The three interactive pickers (searchablePicker, selectMenu,
 * multiSelectMenu) share this windowing math. It is pure, so it is tested
 * here — the TTY rendering around it cannot run headless.
 */
describe("visibleWindow", () => {
  it("keeps the window inside the list for every cursor position", () => {
    for (let total = 1; total < 30; total++) {
      for (let cursor = -2; cursor < total + 2; cursor++) {
        const { start, index } = visibleWindow(cursor, total, 7);
        expect(index).toBeGreaterThanOrEqual(0);
        expect(index).toBeLessThan(total);
        expect(start).toBeGreaterThanOrEqual(0);
        expect(start + 7).toBeGreaterThan(index);
        expect(start).toBeLessThanOrEqual(index);
      }
    }
  });
});
