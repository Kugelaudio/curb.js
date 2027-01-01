import { describe, expect, it } from "vitest";
import { holdsAtStart, UNKNOWN, UNSET } from "./start-value.js";

const names: Record<string, unknown> = { on: true, off: false, empty: "", step: 1, list: [], nothing: null, hook: UNSET };
const at = (condition: string) => holdsAtStart(condition, (name) => (name in names ? names[name] : UNKNOWN));

describe("whether a condition holds when the conversation starts", () => {
  it.each([
    ["on && !off", true],
    ["empty", false],
    ["step === 1", true],
    ["step > 1", false],
    ["list.length === 0", true],
    ["list.some((entry) => entry.ok)", false],
    ["nothing?.name", false],
    ["nothing === undefined || nothing === null", true],
    ["(step as number) >= 1 ? off : on", false],
  ])("reads %s", (condition, expected) => expect(at(condition)).toBe(expected));

  it.each([
    ["hook", false],
    ["hook.data", false],
    ["hook.status === 'done'", false],
    ["hook.items.length === 0", true],
    ["hook !== null", false],
  ])("takes a hook that waits for the conversation as empty: %s", (condition, expected) =>
    expect(at(condition)).toBe(expected),
  );

  it("knows what one side settles, and says so when the source does not show it", () => {
    expect(at("other && off")).toBe(false);
    expect(at("other || on")).toBe(true);
    expect(at("other && on")).toBeUndefined();
    expect(at("check(empty)")).toBeUndefined();
    expect(at("a condition that was cut o\u2026")).toBeUndefined();
  });
});
