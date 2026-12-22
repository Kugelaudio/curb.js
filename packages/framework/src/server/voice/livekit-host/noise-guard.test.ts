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
  const guard = createNoiseGuard();
  const detector = new ScriptedVAD();
  const stream = guard.vad(detector).stream();
  const output = guard.output(new Speaker());
  let speechDuration = 0;
  let speaking = false;
  /** The detector windows, with the speech each still counts towards an interruption. */
  async function hear(ms: number, amplitude: number, { speech = amplitude > 0, replying = false } = {}) {
    const counted: number[] = [];
    for (let at = 0; at < ms; at += WINDOW_MS) {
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
  const cutReply = () => output.clearBuffer();
  return { guard, hear, stopReply, cutReply, transcript: (event: stt.SpeechEvent) => guard.transcript(event) };
}

/** The caller says something on their own at `amplitude`, which the guard learns their level from. */
async function says(line: ReturnType<typeof call>, amplitude = CALLER) {
  await line.hear(640, amplitude);
  await line.hear(256, 0);
  return line.transcript(transcript("How does it work?"));
}

async function opened() {
  const line = call();
  await says(line);
  return line;
}

const dbfs = (amplitude: number) => 20 * Math.log10(amplitude / 32768);
/** 10 dB louder than the caller's ordinary voice: a shout, or the agent's voice coming back loud. */
const LOUD = CALLER * 10 ** (10 / 20);

/** The caller's ordinary "stop" over a reply counts towards an interruption and is answered. */
async function stopsTheReply(line: ReturnType<typeof call>) {
  const counted = await line.hear(640, CALLER, { replying: true });
  expect(counted.at(-1)).toBeGreaterThan(0);
  expect(line.transcript(transcript("stop"))).toHaveLength(1);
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
    // Its interim came before anything was heard over a reply, so it was shown; the words its
    // final has were heard over the reply.
    expect(line.transcript(transcript("and then", INTERIM_TRANSCRIPT))).toHaveLength(1);
    await line.hear(640, below(MARGIN_DB + 4), { speech: false, replying: true });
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
    await line.hear(1500, 0);
    await line.hear(640, below(MARGIN_DB + 4));
    expect(line.transcript(transcript("hello?"))).toHaveLength(1);
  });

  describe("judges a transcript by when its speech was heard, not when it arrives", () => {
    it("answers the caller's first words right after the greeting, which their level was learned from", async () => {
      const line = call();
      await line.hear(640, 0, { replying: true });
      line.stopReply();
      await line.hear(320, CALLER);
      await line.hear(256, 0);
      expect(line.guard.callerLevel()).not.toBeNull();
      expect(line.transcript(transcript("yes", INTERIM_TRANSCRIPT))).toHaveLength(1);
      // Its final comes after the next reply began.
      await line.hear(320, 0, { replying: true });
      expect(line.transcript(transcript("yes, please"))).toHaveLength(1);
    });

    for (const [how, end] of [
      ["ends", (line: ReturnType<typeof call>) => line.stopReply()],
      ["is cut", (line: ReturnType<typeof call>) => line.cutReply()],
    ] as const) {
      it(`answers a quiet answer begun right after a reply ${how}`, async () => {
        const line = await opened();
        await line.hear(640, 0, { replying: true });
        end(line);
        await line.hear(64, 0);
        await line.hear(480, below(MARGIN_DB + 4));
        await line.hear(256, 0);
        expect(line.transcript(transcript("no", INTERIM_TRANSCRIPT))).toHaveLength(1);
        expect(line.transcript(transcript("no, the other one"))).toHaveLength(1);
      });
    }

    it("answers quiet speech that ended before a reply began, whose final arrives during it", async () => {
      const line = await opened();
      await line.hear(480, below(MARGIN_DB + 4));
      await line.hear(256, 0);
      await line.hear(320, 0, { replying: true });
      expect(line.transcript(transcript("and the", stt.SpeechEventType.PREFLIGHT_TRANSCRIPT))).toHaveLength(1);
      expect(line.transcript(transcript("and the address"))).toHaveLength(1);
    });

    it("still drops background speech heard over a reply whose final arrives after it ended", async () => {
      const line = await opened();
      await line.hear(1000, below(MARGIN_DB + 4), { replying: true });
      line.stopReply();
      await line.hear(256, 0);
      expect(line.transcript(transcript("and then", INTERIM_TRANSCRIPT))).toEqual([]);
      expect(line.transcript(transcript("and then we moved the meeting"))).toEqual([]);
    });

    for (const [when, ms] of [
      ["right after", 64],
      ["seconds after", 3000],
    ] as const) {
      it(`answers quiet words the detector missed, said ${when} a reply ended`, async () => {
        const line = await opened();
        await line.hear(640, 0, { replying: true });
        line.stopReply();
        await line.hear(ms, 0);
        await line.hear(320, below(MARGIN_DB + 4), { speech: false });
        await line.hear(128, 0);
        expect(line.transcript(transcript("no", INTERIM_TRANSCRIPT))).toHaveLength(1);
        expect(line.transcript(transcript("no"))).toHaveLength(1);
      });
    }

    it("answers quiet words the detector missed before a reply, whose final arrives during it", async () => {
      const line = await opened();
      await line.hear(320, below(MARGIN_DB + 4), { speech: false });
      await line.hear(128, 0);
      await line.hear(320, 0, { replying: true });
      expect(line.transcript(transcript("no"))).toHaveLength(1);
    });

    it("answers a short quiet answer after speech over the reply that got no transcript", async () => {
      const line = await opened();
      // A cough over the reply, never written down.
      await line.hear(640, below(MARGIN_DB + 4), { replying: true });
      await line.hear(128, 0, { replying: true });
      line.stopReply();
      await line.hear(96, below(MARGIN_DB + 4));
      await line.hear(256, 0);
      expect(line.transcript(transcript("no"))).toHaveLength(1);
    });

    it("still drops words the detector missed over a reply, whose final arrives after it ended", async () => {
      const line = await opened();
      await line.hear(640, below(MARGIN_DB + 4), { speech: false, replying: true });
      line.stopReply();
      await line.hear(256, 0);
      expect(line.transcript(transcript("and then", INTERIM_TRANSCRIPT))).toEqual([]);
      expect(line.transcript(transcript("and then we moved the meeting"))).toEqual([]);
    });

    it("drops background words the detector missed only when the agent spoke since the last final", async () => {
      const line = await opened();
      await line.hear(640, below(MARGIN_DB + 4), { speech: false });
      expect(line.transcript(transcript("anyway"))).toHaveLength(1);
      await line.hear(640, below(MARGIN_DB + 4), { speech: false, replying: true });
      expect(line.transcript(transcript("anyway"))).toEqual([]);
    });
  });

  describe("learns a level one loud stretch does not move", () => {
    it("lets the caller stop a reply at their ordinary level after one shout", async () => {
      const line = await opened();
      await says(line, LOUD);
      expect(line.guard.callerLevel()).toBeCloseTo(dbfs(CALLER), 0);
      await stopsTheReply(line);
    });

    it("comes down as soon as ordinary speech follows a loud first stretch", async () => {
      const line = call();
      await says(line, LOUD);
      expect(line.guard.callerLevel()).toBeCloseTo(dbfs(LOUD), 0);
      await says(line);
      expect(line.guard.callerLevel()).toBeCloseTo(dbfs(CALLER), 0);
      await stopsTheReply(line);
    });

    it("follows a caller who stays louder", async () => {
      const line = await opened();
      await says(line, LOUD);
      await says(line, LOUD);
      await says(line, LOUD);
      expect(line.guard.callerLevel()).toBeCloseTo(dbfs(LOUD), 0);
    });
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
