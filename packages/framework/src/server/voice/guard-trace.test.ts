import { initializeLogger, stt, VAD, VADEventType, type VADEvent, type VADStream } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGuardTrace } from "./guard-trace.js";
import { PageAudioOutput } from "./local-host/local-call-room.js";
import { createEchoGuard } from "./livekit-host/echo-guard.js";
import { EchoMatcher } from "./livekit-host/echo-matcher.js";

initializeLogger({ pretty: false, level: "silent" });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

class Detector extends VAD {
  label = "fixture";
  event!: VADEvent;
  constructor() { super({ updateInterval: 32 }); }
  stream(): VADStream {
    return { next: async () => ({ done: false, value: this.event }), close() {} } as unknown as VADStream;
  }
}

describe("guard tracing", () => {
  it("is disabled unless explicitly enabled", () => {
    for (const value of [undefined, "", "0"]) {
      vi.stubEnv("CURB_VOICE_GUARD_TRACE", value);
      expect(createGuardTrace()).toBeUndefined();
    }
  });

  it("reports only the available matcher frames inside the requested range", () => {
    const matcher = new EchoMatcher(() => 1000);
    expect(matcher.evidence(0)).toMatchObject({ windowFromMs: null, windowToMs: null });
    matcher.heard(new Int16Array(512).fill(5000), 16_000, 1, 0.9);
    expect(matcher.evidence(0)).toMatchObject({ windowFromMs: 970, windowToMs: 980 });
    expect(matcher.evidence(980)).toMatchObject({ windowFromMs: null, windowToMs: null });
  });

  it("records the evidence window and durations for detector and transcript echo decisions", async () => {
    const evidence = { verdict: "echo" as const, lagsMs: [410], echoMs: 310, unexplainedMs: 40, windowFromMs: 200, windowToMs: 900 };
    vi.spyOn(EchoMatcher.prototype, "evidence").mockReturnValue(evidence);
    const records: { event: string; fields: Record<string, unknown> }[] = [];
    const guard = createEchoGuard({ onPhone: () => false, now: () => 1000, trace: (event, fields = {}) => records.push({ event, fields }) });
    const detector = new Detector();
    const frame = new AudioFrame(new Int16Array(512).fill(5000), 16_000, 1, 512);
    const base = { probability: 0.9, frames: [frame], speechDuration: 192, silenceDuration: 0, timestamp: 0, samplesIndex: 0, inferenceDuration: 0, speaking: true, rawAccumulatedSilence: 0, rawAccumulatedSpeech: 192 };
    const stream = guard.vad(detector).stream();
    detector.event = { ...base, type: VADEventType.START_OF_SPEECH };
    await stream.next();
    detector.event = { ...base, type: VADEventType.INFERENCE_DONE };
    await stream.next();
    for (const type of [stt.SpeechEventType.INTERIM_TRANSCRIPT, stt.SpeechEventType.FINAL_TRANSCRIPT]) {
      guard.transcript({ type, alternatives: [{ language: "en" as never, text: "private words", startTime: 0, endTime: 0, confidence: 1 }] });
    }
    expect(records.filter((r) => r.event === "detector_decision")).toHaveLength(1);
    expect(records.filter((r) => r.event === "transcript_decision")).toHaveLength(2);
    for (const { fields } of records.filter((r) => ["detector_decision", "transcript_decision"].includes(r.event))) {
      expect(fields).toMatchObject(evidence);
    }
    expect(JSON.stringify(records)).not.toContain("private words");
    stream.close();
    guard.close();
  });

  it("distinguishes a reused final verdict from the current silent window", () => {
    const evidence = { echoMs: 0, unexplainedMs: 0, lagsMs: [], windowFromMs: null, windowToMs: null };
    vi.spyOn(EchoMatcher.prototype, "evidence")
      .mockReturnValueOnce({ ...evidence, verdict: "echo" })
      .mockReturnValueOnce({ ...evidence, verdict: "silence" });
    const records: { event: string; fields: Record<string, unknown> }[] = [];
    const guard = createEchoGuard({ onPhone: () => false, now: () => 1000, trace: (event, fields = {}) => records.push({ event, fields }) });
    const final: stt.SpeechEvent = { type: stt.SpeechEventType.FINAL_TRANSCRIPT, alternatives: [{ language: "en" as never, text: "private", startTime: 0, endTime: 0, confidence: 1 }] };
    guard.transcript(final);
    guard.transcript(final);
    expect(records.filter((r) => r.event === "transcript_decision").at(-1)?.fields).toMatchObject({
      verdict: "echo", matchedVerdict: "silence", reusedPriorVerdict: true, windowFromMs: null, windowToMs: null,
    });
    guard.close();
  });

  it("correlates guard decisions and playout acknowledgements without transcript text or audio", async () => {
    vi.stubEnv("CURB_VOICE_GUARD_TRACE", "1");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const trace = createGuardTrace()!;
    const output = new PageAudioOutput(() => undefined);
    output.trace = trace;
    await output.captureFrame(new AudioFrame(new Int16Array(480), 24_000, 1, 480));
    const guard = createEchoGuard({ onPhone: () => false, trace, playout: { hold: () => output.hold(), release: () => output.release() } });
    const detector = new Detector();
    const pcm = new AudioFrame(new Int16Array(512).fill(5000), 16_000, 1, 512);
    detector.event = { type: VADEventType.INFERENCE_DONE, probability: 0.9, frames: [pcm], speechDuration: 32, silenceDuration: 0, timestamp: 0, samplesIndex: 0, inferenceDuration: 0, speaking: true, rawAccumulatedSilence: 0, rawAccumulatedSpeech: 32 };
    const stream = guard.vad(detector).stream();
    await stream.next();
    guard.transcript({ type: stt.SpeechEventType.INTERIM_TRANSCRIPT, alternatives: [{ language: "en" as never, text: "private words", startTime: 0, endTime: 0, confidence: 1 }] });
    guard.heardWords("other");
    output.report({ type: "playout_cleared", playedMs: 10 });
    stream.close();
    guard.close();
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines.join("\n")).not.toContain("private words");
    const records = lines.filter((line) => line.includes("voice-timing")).map((line) => JSON.parse(line.slice(line.indexOf("{"))));
    expect(records.map((r) => r.event)).toEqual(expect.arrayContaining(["hold_start", "hold_release", "transcript_arrival", "playout_hold", "playout_ack", "playout_resume"]));
    expect(new Set(records.map((r) => r.callId)).size).toBe(1);
    expect(records.every((r) => typeof r.atMs === "number")).toBe(true);
    expect(records.find((r) => r.event === "hold_start")).toMatchObject({ probability: 0.9, reason: "detector" });
  });
});
