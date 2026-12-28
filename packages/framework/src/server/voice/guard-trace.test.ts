import { initializeLogger, stt, VAD, VADEventType, type VADEvent, type VADStream } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGuardTrace } from "./guard-trace.js";
import { PageAudioOutput } from "./local-host/local-call-room.js";
import { createEchoGuard } from "./livekit-host/echo-guard.js";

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
    vi.stubEnv("CURB_VOICE_GUARD_TRACE", "0");
    expect(createGuardTrace()).toBeUndefined();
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
