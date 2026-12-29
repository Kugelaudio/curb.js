import { initializeLogger, stt, VAD, VADEventType, voice, type VADEvent, type VADStream } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { describe, expect, it } from "vitest";
import type { EchoGuard } from "./echo-guard.js";
import { bothGuards, createNoiseGuard, MIN_LEVEL_DB, MIN_SPEECH_MS, type HeardWords, type NoiseGuardOptions, type ReplyLevel } from "./noise-guard.js";

initializeLogger({ pretty: false, level: "silent" });

const RATE = 16000;
const WINDOW_MS = 32;
const SAMPLES = (RATE * WINDOW_MS) / 1000;
const { FINAL_TRANSCRIPT, INTERIM_TRANSCRIPT, PREFLIGHT_TRANSCRIPT } = stt.SpeechEventType;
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
  const levels: ReplyLevel[] = [];
  const words: HeardWords[] = [];
  const guard = createNoiseGuard(options, (level) => levels.push(level), (heard) => words.push(heard));
  const detector = new ScriptedVAD();
  const stream = guard.vad(detector).stream();
  const output = guard.output(new Speaker());
  let speechDuration = 0;
  let speaking = false;
  /** The speech each detector window still counts towards an interruption. */
  async function hear(ms: number, amplitude: number, { speech = true, replying = false, voiced = true } = {}) {
    const counted: number[] = [];
    for (let t = 0; t < ms; t += WINDOW_MS) {
      if (replying) await output.captureFrame(new AudioFrame(new Int16Array(SAMPLES).fill(100), RATE, 1, SAMPLES));
      const frame = new AudioFrame(new Int16Array(SAMPLES).map((_, i) => (i % 2 === 0 ? amplitude : -amplitude)), RATE, 1, SAMPLES);
      const push = (type: VADEventType) =>
        detector.events.push({
          type, samplesIndex: 0, timestamp: 0, speechDuration, silenceDuration: speech ? 0 : WINDOW_MS, frames: [frame], probability: speech && voiced ? 0.9 : 0.01,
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
  return {
    guard, hear, levels, words,
    stopReply: () => output.onPlaybackFinished({ playbackPosition: 0, interrupted: false }),
    cutReply: () => output.clearBuffer(),
  };
}

type Line = ReturnType<typeof call>;

describe("the noise guard", () => {
  it("traces only the word count and distance to an accepted stop phrase", () => {
    const records: { event: string; fields: Record<string, unknown> }[] = [];
    const guard = createNoiseGuard({}, undefined, undefined, (event, fields = {}) => records.push({ event, fields }));
    for (const text of ["Warte!", "Bitte warte mal", "Warte stopp", "walte mal", "hold on", "Valter", "", "x".repeat(129)]) guard.transcript(transcript(text));
    expect(records.map(({ fields }) => [fields.wordCount, fields.stopPhraseDistance])).toEqual([[1, 0], [3, 0], [2, 0], [2, 1], [2, 0], [1, 3], [0, null], [1, null]]);
    expect(JSON.stringify(records)).not.toMatch(/warte|valter|x{10}/i);
    guard.close();
  });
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

  it("lets a caller interrupt at the level they have spoken at before", async () => {
    // Before any turn, -25 dBFS over the reply is below the threshold.
    expect((await call().hear(320, at(-25), { replying: true })).every((ms) => ms === 0)).toBe(true);
    const line = call();
    for (const db of [-15, -25, -15]) {
      await line.hear(640, at(db));
      await line.hear(256, 0, { speech: false });
      expect(line.guard.transcript(transcript("a turn of the caller's"))).toHaveLength(1);
    }
    // The detector counts the caller's "stop" before any final of it arrives.
    const counted = await line.hear(320, at(-25), { replying: true });
    expect(counted.at(-1)).toBeGreaterThan(0);
  });

  it("takes no turn from the quiet a late final is left with", async () => {
    const line = call();
    await line.hear(640, at(-27));
    line.guard.transcript(transcript("the caller's question"));
    // The detector has not ended the speech yet: these windows are its trailing silence.
    await line.hear(192, at(-60), { voiced: false });
    line.guard.transcript(transcript("its second final"));
    expect(line.guard.thresholdDbfs()).toBe(-34);
  });

  it("takes no turn from a final with nothing voiced, whatever the minimum duration", async () => {
    const line = call({ minSpeechMs: 0 });
    line.guard.transcript(transcript("a final with no audio"));
    await line.hear(192, at(-60), { voiced: false });
    line.guard.transcript(transcript("a final over quiet"));
    expect(line.guard.thresholdDbfs()).toBe(MIN_LEVEL_DB);
  });

  it("measures the caller by their speech, not by the pauses in it", async () => {
    const line = call();
    await line.hear(320, at(-27));
    await line.hear(640, at(-60), { voiced: false });
    line.guard.transcript(transcript("a turn with a pause"));
    expect(line.guard.thresholdDbfs()).toBe(-34);
  });

  it("never sets the threshold above the fixed level, however loud the caller", async () => {
    const line = call();
    await line.hear(640, at(-3));
    await line.hear(256, 0, { speech: false });
    line.guard.transcript(transcript("a loud turn"));
    expect((await line.hear(320, at(MIN_LEVEL_DB + 1), { replying: true })).at(-1)).toBeGreaterThan(0);
  });

  it("drops a final of distant speech over the reply, heard after a gap and room tone", async () => {
    const line = call();
    await line.hear(1500, at(MIN_LEVEL_DB - 15), { replying: true });
    line.stopReply();
    await line.hear(320, 0, { speech: false });
    await line.hear(640, at(-55), { speech: false });
    expect(line.guard.transcript(transcript("and then", INTERIM_TRANSCRIPT))).toHaveLength(1);
    expect(line.guard.transcript(transcript("and then we moved the meeting"))).toEqual([]);
    // The next final is judged by the audio after this one.
    await line.hear(640, at(MIN_LEVEL_DB - 15));
    expect(line.guard.transcript(transcript("can you hear me"))).toHaveLength(1);
  });

  it("keeps the finals of a caller over the reply and of a quiet caller without one", async () => {
    const over = call();
    await over.hear(640, at(MIN_LEVEL_DB + 6), { replying: true });
    expect(over.guard.transcript(transcript("stop"))).toHaveLength(1);
    const quiet = call();
    await quiet.hear(640, at(MIN_LEVEL_DB - 15));
    expect(quiet.guard.transcript(transcript("hello"))).toHaveLength(1);
    const after = call();
    await after.hear(640, 0, { speech: false, replying: true });
    after.stopReply();
    await after.hear(640, at(MIN_LEVEL_DB - 15));
    expect(after.guard.transcript(transcript("so what now"))).toHaveLength(1);
  });

  // The caller drops their voice: 13 dB below the level of their first turn, over the reply.
  async function quietOverReply() {
    const line = call();
    await line.hear(640, at(-20));
    await line.hear(256, 0, { speech: false });
    line.guard.transcript(transcript("I have a question"));
    await line.hear(640, at(-33), { replying: true });
    return line;
  }

  it.each([
    "Stopp.",
    "Stop!",
    "Stopp, stopp.",
    "Moment.",
    "Moment mal, bitte.",
    "Warte mal!",
    "Warten Sie.",
    "Halt.",
    "Nein, halt.",
    "Einen Moment.",
    "Wait.",
    "Wait a second, please.",
    "Hold on.",
    "Hang on a sec.",
  ])("lets a quiet %j over the reply through, and learns no level from it", async (said) => {
    const line = await quietOverReply();
    expect(line.guard.transcript(transcript(said))).toHaveLength(1);
    expect(line.guard.thresholdDbfs()).toBe(-27);
  });

  it.each([
    "Stopp das Meeting auf morgen.",
    "Warte, ich komme gleich.",
    "Please wait here for me.",
    "Bitte.",
    "No, no.",
    "Okay.",
    "Valter.",
    "Wait 500.",
    "",
  ])("drops a quiet %j over the reply", async (said) => {
    const line = await quietOverReply();
    expect(line.guard.transcript(transcript(said))).toEqual([]);
  });

  it("takes a stop word from an earlier interim when the later ones and the final got it wrong", async () => {
    const line = await quietOverReply();
    expect(line.guard.transcript(transcript("Warte.", INTERIM_TRANSCRIPT))).toHaveLength(1);
    // Kugel sends the final's text as an interim first.
    expect(line.guard.transcript(transcript("Valter", INTERIM_TRANSCRIPT))).toHaveLength(1);
    expect(line.guard.transcript(transcript("Valter"))).toHaveLength(1);
    // Only for that final.
    await line.hear(640, at(-33), { replying: true });
    expect(line.guard.transcript(transcript("Valter"))).toEqual([]);
  });

  it("forgets the stop word of speech that got no final once new speech starts", async () => {
    const line = await quietOverReply();
    line.guard.transcript(transcript("Warte.", INTERIM_TRANSCRIPT));
    line.guard.transcript({ type: stt.SpeechEventType.START_OF_SPEECH });
    expect(line.guard.transcript(transcript("Valter"))).toEqual([]);
  });

  it.each([
    ["the speech went on past the stop word", ["Warte."], "Warte ich komme."],
    ["a later interim holds more than the stop word", ["Warte.", "Warte ich komme"], "Warte ich komme."],
    ["the final holds only digits", ["Moment."], "500 600"],
    ["the interim was taken back as the agent's own voice", ["Moment.", ""], "Valter"],
  ])("drops the final when %s", async (_name, interims, final) => {
    const line = await quietOverReply();
    for (const text of interims) line.guard.transcript(transcript(text, INTERIM_TRANSCRIPT));
    expect(line.guard.transcript(transcript(final))).toEqual([]);
  });

  it.each<[string, [string, stt.SpeechEventType][], HeardWords[]]>([
    ["a stop word in an interim", [["Moment.", INTERIM_TRANSCRIPT]], ["stop"]],
    ["one other word, which may be a misheard stop word", [["Waschbecken.", INTERIM_TRANSCRIPT]], []],
    ["a stop word with the words around it", [["Warte mal, bitte.", INTERIM_TRANSCRIPT]], ["stop"]],
    ["a sentence that begins as a stop", [["Moment.", INTERIM_TRANSCRIPT], ["Moment, ich wollte", INTERIM_TRANSCRIPT]], ["stop", "other"]],
    ["an empty interim", [["", INTERIM_TRANSCRIPT]], []],
    ["a stop word taken back", [["Moment", INTERIM_TRANSCRIPT], ["", INTERIM_TRANSCRIPT]], ["stop", "other"]],
    ["a stop word taken back by a preflight", [["Moment", PREFLIGHT_TRANSCRIPT], ["", PREFLIGHT_TRANSCRIPT]], ["stop", "other"]],
    ["a stop word whose final is empty", [["Moment", INTERIM_TRANSCRIPT], ["", FINAL_TRANSCRIPT]], ["stop", "other"]],
    ["a dropped final", [["Valter.", FINAL_TRANSCRIPT]], ["other"]],
    ["a final that goes through to cut the reply", [["Stopp.", FINAL_TRANSCRIPT]], []],
  ])("says what a paused reply should do for %s", async (_name, said, heard) => {
    const line = await quietOverReply();
    line.words.length = 0;
    for (const [text, type] of said) line.guard.transcript(transcript(text, type));
    expect(line.words).toEqual(heard);
  });

  it("reports the level of speech over the reply only, with the level it had to reach", async () => {
    const line = call();
    await line.hear(640, at(MIN_LEVEL_DB - 15));
    await line.hear(640, at(MIN_LEVEL_DB - 15), { speech: false, replying: true });
    expect(line.levels).toEqual([]);
    expect(line.guard.thresholdDbfs()).toBe(MIN_LEVEL_DB);
    line.stopReply();
    await line.hear(640, at(MIN_LEVEL_DB - 10), { replying: true });
    expect(line.levels.at(-1)).toEqual({ speechDbfs: MIN_LEVEL_DB - 10, thresholdDbfs: MIN_LEVEL_DB });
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
});
