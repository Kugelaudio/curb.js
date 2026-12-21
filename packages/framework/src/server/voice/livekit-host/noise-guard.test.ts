import { initializeLogger, stt, VAD, VADEventType, voice, type VADEvent, type VADStream } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EchoGuard } from "./echo-guard.js";
import { bothGuards, createNoiseGuard, MARGIN_DB, NEAR_MS } from "./noise-guard.js";

initializeLogger({ pretty: false, level: "silent" });

const RATE = 16000;
const WINDOW_MS = 32;
const SAMPLES = (RATE * WINDOW_MS) / 1000;
const { FINAL_TRANSCRIPT, INTERIM_TRANSCRIPT } = stt.SpeechEventType;
/** The caller's level at the phone, and what arrives `db` below it. */
const CALLER = 8000;
const below = (db: number) => CALLER * 10 ** (-db / 20);

class ScriptedVAD extends VAD {
  label = "test.ScriptedVAD";
  readonly events: VADEvent[] = [];
  constructor() {
    super({ updateInterval: WINDOW_MS });
  }
  stream(): VADStream {
    return { next: async () => ({ done: false, value: this.events.shift()! }), close: () => undefined } as unknown as VADStream;
  }
}

class Speaker extends voice.AudioOutput {
  constructor() {
    super(RATE, undefined, { pause: true });
  }
  clearBuffer(): void {}
}

const transcript = (text: string, type = FINAL_TRANSCRIPT): stt.SpeechEvent => ({ type, alternatives: [{ language: "en" as never, text, startTime: 0, endTime: 0, confidence: 1 }] });

/** A call on a clock of its own, fed by the window: what the microphone hears, whether the
 * detector calls it speech, and whether the agent's voice plays meanwhile. */
function call() {
  let clock = 0;
  const guard = createNoiseGuard({ now: () => clock });
  const detector = new ScriptedVAD();
  const stream = guard.vad(detector).stream();
  const output = guard.output(new Speaker());
  let speechDuration = 0;
  let speaking = false;
  /** The detector windows, with the speech each still counts towards an interruption. */
  async function hear(ms: number, amplitude: number, { speech = amplitude > 0, replying = false } = {}) {
    const counted: number[] = [];
    for (let at = 0; at < ms; at += WINDOW_MS) {
      clock += WINDOW_MS;
      if (replying) await output.captureFrame(new AudioFrame(new Int16Array(SAMPLES).fill(100), RATE, 1, SAMPLES));
      const frame = new AudioFrame(new Int16Array(SAMPLES).map((_, i) => (i % 2 === 0 ? amplitude : -amplitude)), RATE, 1, SAMPLES);
      const push = (type: VADEventType) =>
        detector.events.push({
          type, samplesIndex: 0, timestamp: 0, speechDuration, silenceDuration: speech ? 0 : WINDOW_MS, frames: [frame], probability: speech ? 0.9 : 0.01,
          inferenceDuration: 0, speaking, rawAccumulatedSilence: 0, rawAccumulatedSpeech: speechDuration,
        });
      if (speech) speechDuration += WINDOW_MS;
      if (speech && !speaking) {
        speaking = true;
        push(VADEventType.START_OF_SPEECH);
      }
      push(VADEventType.INFERENCE_DONE);
      if (!speech && speaking) {
        speaking = false;
        speechDuration = 0;
        push(VADEventType.END_OF_SPEECH);
      }
      while (detector.events.length > 0) {
        const { value } = await stream.next();
        if (value!.type === VADEventType.INFERENCE_DONE && speech) counted.push(value!.speechDuration);
      }
    }
    return counted;
  }
  const stopReply = () => output.onPlaybackFinished({ playbackPosition: 0, interrupted: false });
  const later = (ms: number) => void (clock += ms);
  return { guard, hear, stopReply, later, transcript: (event: stt.SpeechEvent) => guard.transcript(event) };
}

/** The caller says something on their own, which the guard learns their level from. */
async function opened() {
  const line = call();
  await line.hear(640, CALLER);
  await line.hear(256, 0);
  line.transcript(transcript("How does it work?"));
  return line;
}

describe("the noise guard", () => {
  beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => undefined));
  afterEach(() => void vi.restoreAllMocks());

  it("holds nothing back before the caller has spoken on their own", async () => {
    const line = call();
    const counted = await line.hear(640, below(15), { replying: true });
    expect(counted.at(-1)).toBeGreaterThan(0);
    expect(line.guard.callerLevel()).toBeNull();
    expect(line.transcript(transcript("and then on Thursday"))).toHaveLength(1);
  });

  it("learns the caller's level from what they say while the agent is quiet", async () => {
    const line = await opened();
    expect(line.guard.callerLevel()).toBeCloseTo(20 * Math.log10(CALLER / 32768), 0);
  });

  it("does not let speech from further away stop the reply, or answer its words", async () => {
    const line = await opened();
    const counted = await line.hear(2000, below(MARGIN_DB + 4), { replying: true });
    expect(counted.every((ms) => ms === 0)).toBe(true);
    expect(line.transcript(transcript("and then", INTERIM_TRANSCRIPT))).toEqual([]);
    expect(line.transcript(transcript("and then we moved the meeting to Thursday"))).toEqual([]);
  });

  it("turns a final whose interim was shown into an empty interim, which clears it", async () => {
    const line = await opened();
    // Its interim came while the agent was quiet, so it was shown; the reply began before its final.
    await line.hear(320, below(MARGIN_DB + 4));
    expect(line.transcript(transcript("and then", INTERIM_TRANSCRIPT))).toHaveLength(1);
    await line.hear(640, below(MARGIN_DB + 4), { replying: true });
    expect(line.transcript(transcript("and then we moved the meeting to Thursday"))).toMatchObject([{ type: INTERIM_TRANSCRIPT, alternatives: [{ text: "" }] }]);
  });

  it("lets the caller stop the reply, quieter than they opened too, and answers them", async () => {
    for (const db of [0, MARGIN_DB - 2]) {
      const line = await opened();
      const counted = await line.hear(640, below(db), { replying: true });
      expect(counted.at(-1)).toBeGreaterThan(0);
      expect(line.transcript(transcript("stop"))).toHaveLength(1);
    }
  });

  it("answers a short word said over the reply that the detector missed", async () => {
    const line = await opened();
    await line.hear(320, below(2), { speech: false, replying: true });
    expect(line.transcript(transcript("stop"))).toHaveLength(1);
  });

  it(`does not take a knock shorter than ${NEAR_MS} ms at the caller's level for them`, async () => {
    const line = await opened();
    await line.hear(1000, below(MARGIN_DB + 6), { replying: true });
    await line.hear(WINDOW_MS * 2, CALLER, { replying: true });
    const counted = await line.hear(1000, below(MARGIN_DB + 6), { replying: true });
    expect(counted.every((ms) => ms === 0)).toBe(true);
    expect(line.transcript(transcript("and then"))).toEqual([]);
  });

  it("answers quiet words once the agent has been silent a while", async () => {
    const line = await opened();
    await line.hear(320, 0, { replying: true });
    line.stopReply();
    line.later(1500);
    await line.hear(640, below(MARGIN_DB + 4));
    expect(line.transcript(transcript("hello?"))).toHaveLength(1);
  });

  it("gives both guards of a call every transcript", () => {
    const seen: string[] = [];
    const recording = (name: string): EchoGuard => ({
      vad: (vad) => vad,
      output: (output) => output,
      transcript: (event) => {
        seen.push(name);
        return name === "first" ? [] : [event];
      },
      close: () => undefined,
    });
    expect(bothGuards(recording("first"), recording("second")).transcript(transcript("hi"))).toEqual([]);
    expect(seen).toEqual(["first", "second"]);
  });
});
