import { initializeLogger, stt, VAD, VADEventType, voice, type VADEvent, type VADStream } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { describe, expect, it } from "vitest";
import type { EchoGuard } from "./echo-guard.js";
import { bothGuards, createNoiseGuard, MIN_LEVEL_DB, MIN_SPEECH_MS, type NoiseGuardOptions } from "./noise-guard.js";

const REPLY = "Let us go through this, step by step.";

initializeLogger({ pretty: false, level: "silent" });

const RATE = 16000;
const WINDOW_MS = 32;
const SAMPLES = (RATE * WINDOW_MS) / 1000;
const { FINAL_TRANSCRIPT, INTERIM_TRANSCRIPT } = stt.SpeechEventType;
/** A square wave whose level is `db` dBFS. */
const at = (db: number) => Math.round(32768 * 10 ** (db / 20));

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
function call(options?: NoiseGuardOptions) {
  let interrupted = 0;
  const guard = createNoiseGuard({ ...options, interrupt: () => void (interrupted += 1) });
  const detector = new ScriptedVAD();
  const stream = guard.vad(detector).stream();
  const output = guard.output(new Speaker());
  let speechDuration = 0;
  let speaking = false;
  /** The speech each detector window still counts towards an interruption. */
  async function hear(ms: number, amplitude: number, { speech = true, replying = false } = {}) {
    const counted: number[] = [];
    for (let t = 0; t < ms; t += WINDOW_MS) {
      if (replying) await output.captureFrame(new AudioFrame(new Int16Array(SAMPLES).fill(100), RATE, 1, SAMPLES));
      const frame = new AudioFrame(new Int16Array(SAMPLES).map((_, i) => (i % 2 === 0 ? amplitude : -amplitude)), RATE, 1, SAMPLES);
      const push = (type: VADEventType) =>
        detector.events.push({
          type, samplesIndex: 0, timestamp: 0, speechDuration, silenceDuration: speech ? 0 : WINDOW_MS, frames: [frame], probability: speech ? 0.9 : 0.01,
          inferenceDuration: 0, speaking, rawAccumulatedSilence: 0, rawAccumulatedSpeech: speechDuration,
        });
      if (speech) speechDuration += WINDOW_MS;
      push(VADEventType.INFERENCE_DONE);
      if (speech && !speaking) {
        speaking = true;
        push(VADEventType.START_OF_SPEECH);
      }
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
  /** The reply's text going to speech synthesis. */
  async function speak(text: string) {
    for await (const _ of guard.reply!((async function* () { yield* text.split(/(?<= )/u); })()));
  }
  return {
    guard, hear, speak,
    interrupted: () => interrupted,
    stopReply: () => output.onPlaybackFinished({ playbackPosition: 0, interrupted: false }),
    cutReply: () => output.clearBuffer(),
  };
}

type Line = ReturnType<typeof call>;

describe("the noise guard", () => {
  // Each case: what the microphone hears, and whether its last detector window lets the speech
  // interrupt the reply (it still counts how long the speech has lasted).
  const cases: [string, (line: Line) => Promise<number[]>, boolean][] = [
    ["speech at the level, long enough, over the reply", (line) => line.hear(640, at(MIN_LEVEL_DB + 6), { replying: true }), true],
    ["speech just above the level for exactly the duration", (line) => line.hear(MIN_SPEECH_MS, at(MIN_LEVEL_DB + 1), { replying: true }), true],
    ["speech at the level, one window short of the duration", (line) => line.hear(MIN_SPEECH_MS - WINDOW_MS, at(MIN_LEVEL_DB + 6), { replying: true }), false],
    ["speech just below the level, for seconds", (line) => line.hear(3000, at(MIN_LEVEL_DB - 1), { replying: true }), false],
    ["digital silence the detector calls speech", (line) => line.hear(1000, 0, { replying: true }), false],
    ["quiet speech with no reply playing", (line) => line.hear(640, at(MIN_LEVEL_DB - 15)), true],
    ["a quiet caller at -30 dBFS, for seconds, over the reply", (line) => line.hear(2000, at(-30), { replying: true }), false],
    [
      "one knock, then quiet speech",
      async (line) => [...(await line.hear(WINDOW_MS, at(-6), { replying: true })), ...(await line.hear(640, at(MIN_LEVEL_DB - 10), { replying: true }))],
      false,
    ],
    [
      "quiet speech, then the caller at the level",
      async (line) => [...(await line.hear(640, at(MIN_LEVEL_DB - 10), { replying: true })), ...(await line.hear(320, at(MIN_LEVEL_DB + 6), { replying: true }))],
      true,
    ],
    [
      "quiet speech, then the reply is cut",
      async (line) => {
        await line.hear(640, at(MIN_LEVEL_DB - 10), { replying: true });
        line.cutReply();
        return line.hear(64, at(MIN_LEVEL_DB - 10));
      },
      true,
    ],
    [
      "quiet speech, then the reply finishes",
      async (line) => {
        await line.hear(640, at(MIN_LEVEL_DB - 10), { replying: true });
        line.stopReply();
        return line.hear(64, at(MIN_LEVEL_DB - 10));
      },
      true,
    ],
  ];

  it.each(cases)("%s", async (_name, hear, interrupts) => {
    const line = call();
    const counted = await hear(line);
    if (interrupts) expect(counted.at(-1)).toBeGreaterThan(0);
    else expect(counted.every((ms) => ms === 0)).toBe(true);
    expect(line.interrupted()).toBe(0);
  });

  // Each case: what speech-to-text writes down, with a quiet caller at -30 dBFS speaking over the
  // reply or after it; whether the transcript goes on, and whether it stops the reply.
  const words: [string, string, stt.SpeechEventType, { replying: boolean }, { kept: boolean; interrupts: boolean }][] = [
    ["two words of the quiet caller over the reply", "wait, please", INTERIM_TRANSCRIPT, { replying: true }, { kept: true, interrupts: true }],
    ["a sentence of theirs over the reply", "no that is not what I asked", INTERIM_TRANSCRIPT, { replying: true }, { kept: true, interrupts: true }],
    ["one word of theirs over the reply", "stop", INTERIM_TRANSCRIPT, { replying: true }, { kept: true, interrupts: false }],
    ["the start of the reply coming back", "let us go", INTERIM_TRANSCRIPT, { replying: true }, { kept: false, interrupts: false }],
    ["the start of the reply coming back, cased and punctuated otherwise", "Let us, go through", INTERIM_TRANSCRIPT, { replying: true }, { kept: false, interrupts: false }],
    ["words of the reply that are not its start", "step by step", INTERIM_TRANSCRIPT, { replying: true }, { kept: true, interrupts: true }],
    ["more words than the reply has", "let us go through this step by step now", INTERIM_TRANSCRIPT, { replying: true }, { kept: true, interrupts: true }],
    ["two words with no reply playing", "wait please", INTERIM_TRANSCRIPT, { replying: false }, { kept: true, interrupts: false }],
    ["a final over the reply", "wait, please", FINAL_TRANSCRIPT, { replying: true }, { kept: true, interrupts: false }],
    ["a final of the start of the reply", "let us go", FINAL_TRANSCRIPT, { replying: true }, { kept: true, interrupts: false }],
  ];

  it.each(words)("%s", async (_name, text, type, { replying }, { kept, interrupts }) => {
    const line = call();
    await line.speak(REPLY);
    const counted = await line.hear(640, at(-30), { replying });
    if (replying) expect(counted.every((ms) => ms === 0)).toBe(true);
    const event = transcript(text, type);
    expect(line.guard.transcript(event)).toEqual(kept ? [event] : []);
    expect(line.interrupted()).toBe(interrupts ? 1 : 0);
  });

  it("lets the detector's speech count once words have interrupted", async () => {
    const line = call();
    await line.speak(REPLY);
    await line.hear(640, at(-30), { replying: true });
    line.guard.transcript(transcript("wait, please", INTERIM_TRANSCRIPT));
    expect((await line.hear(64, at(-30), { replying: true })).at(-1)).toBeGreaterThan(0);
  });

  it("matches the echo against the reply being spoken, not the one before", async () => {
    const line = call();
    await line.speak(REPLY);
    await line.speak("Your policy covers water damage.");
    await line.hear(320, at(-30), { replying: true });
    const event = transcript("let us go", INTERIM_TRANSCRIPT);
    expect(line.guard.transcript(event)).toEqual([event]);
    expect(line.interrupted()).toBe(1);
  });

  it("starts each stretch of speech over", async () => {
    const line = call();
    await line.hear(640, at(MIN_LEVEL_DB + 6), { replying: true });
    await line.hear(256, 0, { speech: false, replying: true });
    const counted = await line.hear(640, at(MIN_LEVEL_DB - 10), { replying: true });
    expect(counted.every((ms) => ms === 0)).toBe(true);
  });

  it("takes its duration and level as options", async () => {
    const quiet = at(MIN_LEVEL_DB - 10);
    expect((await call({ minLevelDb: MIN_LEVEL_DB - 12 }).hear(320, quiet, { replying: true })).at(-1)).toBeGreaterThan(0);
    expect((await call({ minSpeechMs: 640 }).hear(320, at(MIN_LEVEL_DB + 6), { replying: true })).every((ms) => ms === 0)).toBe(true);
  });

  it("never holds back a transcript, even of speech it kept from interrupting", async () => {
    const line = call();
    expect(await line.hear(640, at(MIN_LEVEL_DB - 15), { replying: true })).toSatisfy((counted: number[]) => counted.every((ms) => ms === 0));
    for (const event of [transcript("and then", INTERIM_TRANSCRIPT), transcript("and then we moved the meeting")]) {
      expect(line.guard.transcript(event)).toEqual([event]);
    }
  });

  it("gives the second guard of a call only the transcripts the first kept", () => {
    const seen: string[] = [];
    const recording = (name: string, keep: (text: string) => boolean): EchoGuard => ({
      vad: (vad) => vad,
      output: (output) => output,
      transcript: (event) => {
        const text = event.alternatives![0]!.text;
        seen.push(`${name}: ${text}`);
        return keep(text) ? [event] : [];
      },
      close: () => undefined,
    });
    const both = bothGuards(recording("first", (text) => text !== "echo"), recording("second", () => true));
    expect(both.transcript(transcript("echo"))).toEqual([]);
    expect(both.transcript(transcript("caller"))).toHaveLength(1);
    expect(seen).toEqual(["first: echo", "first: caller", "second: caller"]);
  });

  it("passes a reply's text through both guards unchanged", async () => {
    const both = bothGuards(createNoiseGuard(), createNoiseGuard());
    const out: string[] = [];
    for await (const chunk of both.reply!((async function* () { yield "Let us "; yield "go."; })())) out.push(chunk);
    expect(out).toEqual(["Let us ", "go."]);
  });
});
