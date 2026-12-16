import { describe, expect, it } from "vitest";
import type { CallReporter } from "../../../hosted/call-reporter.js";
import { createReplyWait } from "./reply-wait.js";

function setup() {
  let clock = 0;
  const waits: Array<{ name: string; payload: Record<string, unknown>; durationMs?: number }> = [];
  const reporter = {
    event: (name: string, payload: Record<string, unknown>, durationMs?: number) => waits.push({ name, payload, durationMs }),
  } as unknown as CallReporter;
  const wait = createReplyWait({ reporter, pauseMs: 800, now: () => clock });
  return { wait, waits, at: (ms: number) => (clock = ms) };
}

describe("createReplyWait", () => {
  it("records the wait from the caller's last word to the agent's first audio", () => {
    const { wait, waits, at } = setup();
    at(1_000);
    wait.callerAudio(true);
    at(3_800); // the last word ended at 3_000
    wait.callerAudio(false);
    at(3_940);
    wait.agentSpeaking();
    expect(waits).toEqual([{ name: "latency", payload: { metric: "end_to_end" }, durationMs: 940 }]);
  });

  it("measures an agent that answers within the caller's closing pause", () => {
    const { wait, waits, at } = setup();
    wait.callerAudio(true);
    at(3_500); // 500 ms after the last word at 3_000, before the watch says the caller stopped
    wait.agentSpeaking(3_500);
    at(3_800);
    wait.callerAudio(false);
    expect(waits.map((w) => w.durationMs)).toEqual([500]);
  });

  it("does not measure an agent that starts while the caller is still talking", () => {
    const { wait, waits, at } = setup();
    wait.callerAudio(true);
    at(2_000);
    wait.agentSpeaking();
    at(3_800); // the caller's last word was at 3_000, after the agent started
    wait.callerAudio(false);
    at(4_000);
    wait.agentSpeaking();
    expect(waits).toEqual([]);
  });

  it("measures once per caller line: not the opening, not a second line", () => {
    const { wait, waits, at } = setup();
    at(500);
    wait.agentSpeaking();
    at(1_000);
    wait.callerAudio(true);
    at(2_800);
    wait.callerAudio(false);
    at(3_200);
    wait.agentSpeaking();
    at(6_000);
    wait.agentSpeaking();
    expect(waits.map((w) => w.durationMs)).toEqual([1_200]);
  });

  it("measures from the caller's latest line when they speak again before the reply", () => {
    const { wait, waits, at } = setup();
    wait.callerAudio(true);
    at(1_800);
    wait.callerAudio(false);
    at(2_000);
    wait.callerAudio(true);
    at(3_800);
    wait.callerAudio(false);
    at(4_100);
    wait.agentSpeaking();
    expect(waits.map((w) => w.durationMs)).toEqual([1_100]);
  });

  it("keeps the call going when the record cannot be written", () => {
    let clock = 0;
    const reporter = { event: () => { throw new Error("closed"); } } as unknown as CallReporter;
    const wait = createReplyWait({ reporter, pauseMs: 800, now: () => clock });
    wait.callerAudio(true);
    clock = 1_800;
    wait.callerAudio(false);
    clock = 2_000;
    expect(() => wait.agentSpeaking()).not.toThrow();
  });
});
