import { initializeLogger, stt, VAD, VADEventType, voice, type VADEvent, type VADStream } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT, CALLER, mixed, pcm16, returned, speech, startingAt, VOICE_RATE } from "../../../test-fixtures/synthetic-voice.js";
import { createEchoGuard, VAD_INTERRUPTION_MS, type EchoGuard } from "./echo-guard.js";
import { finalBoundaryMs } from "./turn-boundary.js";

initializeLogger({ pretty: false, level: "silent" });

const STEP_MS = 32;
const { FINAL_TRANSCRIPT, INTERIM_TRANSCRIPT } = stt.SpeechEventType;

/** Hands out the events a test writes. */
class ScriptedVAD extends VAD {
  label = "test.ScriptedVAD";
  readonly events: VADEvent[] = [];
  constructor() {
    super({ updateInterval: STEP_MS });
  }
  stream(): VADStream {
    return { next: async () => ({ done: false, value: this.events.shift()! }), close: () => undefined } as unknown as VADStream;
  }
}

class Speaker extends voice.AudioOutput {
  readonly played: AudioFrame[] = [];
  constructor() {
    super(VOICE_RATE, undefined, { pause: true });
  }
  override async captureFrame(frame: AudioFrame): Promise<void> {
    await super.captureFrame(frame);
    this.played.push(frame);
  }
  clearBuffer(): void {}
}

type Heard = { at: number; boundary?: number; text: string; type?: stt.SpeechEventType };

/**
 * A call on a clock of its own: the agent plays `agent`, its microphone carries `microphone`,
 * and speech-to-text says `transcripts` at their times. Returns when speech would have stopped
 * the reply, and the transcripts LiveKit gets to see.
 */
async function hear({ agent, microphone, transcripts = [], onPhone = false, lingersMs = 0 }: { agent: Float32Array; microphone: Float32Array; transcripts?: Heard[]; onPhone?: boolean; /** How long the detector still hears a voice that ended. */ lingersMs?: number }) {
  let clock = 0;
  const guard: EchoGuard = createEchoGuard({ onPhone: () => onPhone, now: () => clock });
  const detector = new ScriptedVAD();
  const stream = guard.vad(detector).stream();
  const output = guard.output(new Speaker());
  const frameAt = (signal: Float32Array, ms: number) => {
    const data = pcm16(signal, ms, STEP_MS);
    return new AudioFrame(data, VOICE_RATE, 1, data.length);
  };
  const waiting = [...transcripts];
  const interrupts: number[] = [];
  const passed: { type: stt.SpeechEventType; text: string }[] = [];
  let replying = false;
  let speechDuration = 0;
  let silenceDuration = 0;
  let loudUntil = -1;
  let speaking = false;
  let interrupted = false;
  for (let ms = 0; ms < (microphone.length * 1000) / VOICE_RATE; ms += STEP_MS) {
    clock = ms;
    const said = frameAt(agent, ms);
    replying ||= said.data.some((sample) => sample !== 0);
    if (replying) await output.captureFrame(said);
    clock = ms + STEP_MS;
    const frame = frameAt(microphone, ms);
    if (frame.data.reduce((sum, sample) => sum + sample ** 2, 0) / frame.data.length > 60 ** 2) loudUntil = ms + lingersMs;
    const loud = ms <= loudUntil;
    if (loud) speechDuration += STEP_MS;
    silenceDuration = loud ? 0 : silenceDuration + STEP_MS;
    const push = (type: VADEventType) =>
      detector.events.push({
        type, samplesIndex: 0, timestamp: 0, speechDuration, silenceDuration, frames: [frame], probability: loud ? 1 : 0, inferenceDuration: 0,
        speaking, rawAccumulatedSilence: silenceDuration, rawAccumulatedSpeech: speechDuration,
      });
    if (loud && !speaking && speechDuration >= 2 * STEP_MS) {
      speaking = true;
      push(VADEventType.START_OF_SPEECH);
    }
    push(VADEventType.INFERENCE_DONE);
    if (silenceDuration >= 200) {
      if (speaking) push(VADEventType.END_OF_SPEECH);
      speaking = interrupted = false;
      speechDuration = 0;
    }
    while (detector.events.length > 0) {
      const { value } = await stream.next();
      if (value!.type !== VADEventType.INFERENCE_DONE || value!.speechDuration < VAD_INTERRUPTION_MS || interrupted) continue;
      interrupted = true;
      interrupts.push(clock);
    }
    while (waiting.length > 0 && waiting[0]!.at <= clock) {
      const { text, boundary, type = FINAL_TRANSCRIPT } = waiting.shift()!;
      const incoming: stt.SpeechEvent = { type, alternatives: [{ language: "en" as never, text, startTime: 0, endTime: 0, confidence: 1 }] };
      if (boundary !== undefined) finalBoundaryMs.set(incoming, boundary);
      for (const event of guard.transcript(incoming)) {
        passed.push({ type: event.type, text: event.alternatives![0].text });
      }
    }
  }
  return { interrupts, passed };
}

const WORDS = 11;
/** Six seconds of reply, then nothing. */
const reply = startingAt(200, speech(AGENT, WORDS, 6000));
const quiet = new Float32Array(8 * VOICE_RATE);
/** The audio route changes at 3 s: the echo comes back much later than it did before. */
const routeChange = (ms: number) => (ms < 3000 ? 110 : 580);
/** The canceller lets a second and a half of the reply through, then has caught up. */
const leak = (from: number, to: number, gain = 0.25) => returned(reply, gain, routeChange).map((sample, i) => (i >= from * VOICE_RATE && i < to * VOICE_RATE ? sample : 0));

/** Model a second pass through capture processing with timing drift and steady noise. */
function distortedEcho(until: number, driftMs: number): Float32Array {
  const source = leak(3.2, until, 0.03);
  let seed = 7521;
  return quiet.map((_, i) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const at = Math.round(i + (driftMs / 1000) * VOICE_RATE * Math.sin((i / VOICE_RATE) * 12));
    return (source[at] ?? 0) + (seed / 2 ** 31 - 1) * 0.001;
  });
}

describe("the echo guard", () => {
  beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => undefined));
  afterEach(() => void vi.restoreAllMocks());

  it("does not take the agent's returning voice for the caller when the audio route changes", async () => {
    const microphone = mixed(leak(3.2, 5), quiet);
    const transcripts = [{ at: 5200, text: "step by step" }];
    // A phone call is left alone, whatever comes back on its line: the reply stops itself, and is answered.
    const before = await hear({ agent: reply, microphone, transcripts, onPhone: true });
    expect(before.interrupts.length).toBeGreaterThan(0);
    expect(before.passed).toEqual([{ type: FINAL_TRANSCRIPT, text: "step by step" }]);

    vi.mocked(console.log).mockClear();
    expect(await hear({ agent: reply, microphone, transcripts })).toEqual({ interrupts: [], passed: [] });
    // What was said reaches no log.
    const logged = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(logged).toContain("not a caller turn");
    expect(logged).not.toContain("step by step");
  });

  it("drops a transcript of the echo that arrives more than a second after it", async () => {
    const { passed } = await hear({ agent: reply, microphone: mixed(leak(3.2, 5), quiet), transcripts: [{ at: 6300, text: "step by step" }] });
    expect(passed).toEqual([]);
  });

  it.each([0.03, 0.06, 0.12])("recognizes returning speech at gain %s in steady noise and keeps a quiet reply", async (gain) => {
    let seed = 7521;
    const background = quiet.map(() => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed / 2 ** 31 - 1) * 0.002;
    });
    const microphone = mixed(background, leak(3.2, 4.4, gain), startingAt(5100, speech(CALLER, 23, 500), 0.005));
    const transcripts = [{ at: 5000, boundary: 4900, text: "step by step" }, { at: 5800, boundary: 5700, text: "wait" }];
    expect(await hear({ agent: reply, microphone, transcripts })).toEqual({
      interrupts: [], passed: [{ type: FINAL_TRANSCRIPT, text: "wait" }],
    });
  });

  it("checks a distorted phrase again without changing live interruptions or short commands", async () => {
    const microphone = distortedEcho(3.8, 3);
    const check = (text: string, input: Float32Array = microphone) =>
      hear({ agent: reply, microphone: input, transcripts: [{ at: 5000, boundary: 4900, text }] });

    expect(await check("step by step")).toEqual({ interrupts: [], passed: [] });
    expect(await check("stop!")).toEqual({ interrupts: [], passed: [{ type: FINAL_TRANSCRIPT, text: "stop!" }] });
    const overlap = mixed(microphone, startingAt(3500, speech(CALLER, 23, 1000), 0.05));
    expect((await check("please wait", overlap)).passed).toEqual([{ type: FINAL_TRANSCRIPT, text: "please wait" }]);
  });

  it("preserves a quiet independent sound in a gap between syllables of a distorted echo", async () => {
    const microphone = distortedEcho(4.4, 1.5).map((sample, i) => {
      const t = i / VOICE_RATE;
      return t >= 3.4 && t < 3.5 ? 0.002 * Math.sin(2 * Math.PI * 320 * t) : sample;
    });
    const transcripts = [{ at: 5000, boundary: 4900, text: "please wait" }];
    expect((await hear({ agent: reply, microphone, transcripts })).passed).toEqual([{ type: FINAL_TRANSCRIPT, text: "please wait" }]);
  });

  it("uses the first final's audio when the echo revision arrives after the caller has finished", async () => {
    const microphone = mixed(leak(3.2, 4.4), startingAt(5100, speech(CALLER, 23, 500)), quiet);
    const transcripts = [
      { at: 6000, boundary: 4900, text: "step by step" },
      { at: 6400, boundary: 5900, text: "wait" },
    ];
    expect((await hear({ agent: reply, microphone, transcripts })).passed).toEqual([{ type: FINAL_TRANSCRIPT, text: "wait" }]);
  });

  it("keeps a quick caller final even when the previous echo had no final", async () => {
    const microphone = mixed(leak(3.2, 4.4), startingAt(5100, speech(CALLER, 23, 500)), quiet);
    const transcripts = [{ at: 5620, boundary: 5590, text: "wait" }];
    expect((await hear({ agent: reply, microphone, transcripts })).passed).toEqual([{ type: FINAL_TRANSCRIPT, text: "wait" }]);
  });

  it("keeps a quiet word below the detector threshold just after an echo final", async () => {
    const microphone = mixed(leak(3.2, 4.4), startingAt(5100, speech(CALLER, 23, 500), 0.003), quiet);
    const transcripts = [{ at: 5000, text: "step by step" }, { at: 5800, text: "wait" }];
    expect((await hear({ agent: reply, microphone, transcripts })).passed).toEqual([{ type: FINAL_TRANSCRIPT, text: "wait" }]);
  });

  it("keeps a repeated phrase with a separate consonant before the matching vowels", async () => {
    const phrase = speech(AGENT, WORDS, 900);
    const agent = startingAt(3000, phrase);
    const onset = Float32Array.from({ length: VOICE_RATE / 10 }, (_, i) => 0.008 * Math.sin(i * 2.3));
    const microphone = mixed(startingAt(3300, onset), startingAt(3400, phrase, 0.2), quiet);
    const transcripts = [{ at: 4650, text: "step by step" }];
    const heard = await hear({ agent, microphone, transcripts });
    expect(heard.passed).toHaveLength(1);
    expect(heard.interrupts).toEqual((await hear({ agent, microphone, onPhone: true })).interrupts);
  });

  it("drops every part of an echo that speech-to-text splits", async () => {
    const transcripts = [{ at: 5200, text: "step by" }, { at: 5600, text: "step" }];
    expect((await hear({ agent: reply, microphone: mixed(leak(3.2, 5), quiet), transcripts })).passed).toEqual([]);
  });

  it("does not take the silence after an echo, where the detector still hears a voice, for the caller", async () => {
    const microphone = mixed(leak(3.2, 4.4), quiet);
    const silent = microphone.map((sample, i) => (i >= 4.4 * VOICE_RATE ? 0 : sample));
    const heard = await hear({ agent: reply, microphone: silent, transcripts: [{ at: 5000, text: "step by step" }], lingersMs: 320 });
    expect(heard).toEqual({ interrupts: [], passed: [] });
  });

  it("does not count the caller's question, transcribed while they still spoke, towards the echo of the answer", async () => {
    // Their final arrives before the pause that ends their speech, and then the reply begins.
    const answer = startingAt(1500, speech(AGENT, WORDS, 5000));
    const returning = returned(answer, 0.25, () => 580).map((sample, i) => (i >= 3.2 * VOICE_RATE && i < 5 * VOICE_RATE ? sample : 0));
    const microphone = mixed(speech(CALLER, 23, 1200), returning, quiet);
    const transcripts = [{ at: 1100, text: "how does it work" }, { at: 5200, text: "step by step" }];
    expect((await hear({ agent: answer, microphone, transcripts })).passed).toEqual([{ type: FINAL_TRANSCRIPT, text: "how does it work" }]);
  });

  it("clears an interim transcript that was shown before its echo was recognized", async () => {
    const transcripts = [{ at: 3232, text: "st", type: INTERIM_TRANSCRIPT }, { at: 5200, text: "step by step" }];
    expect((await hear({ agent: reply, microphone: mixed(leak(3.2, 5), quiet), transcripts })).passed).toEqual([
      { type: INTERIM_TRANSCRIPT, text: "st" },
      { type: INTERIM_TRANSCRIPT, text: "" },
    ]);
  });

  describe("a caller who talks over the reply", () => {
    const phrases = { "in words of their own": 23, "repeating the agent's words": WORDS };
    for (const [name, words] of Object.entries(phrases)) {
      it.each([["at a normal level", 0.5], ["quietly", 0.05]])(`interrupts as soon as without the guard, ${name}, %s`, async (_, gain) => {
        const microphone = mixed(startingAt(3500, speech(CALLER, words, 1800), gain), quiet);
        const transcripts = [{ at: 5500, text: "step by step" }];
        const guarded = await hear({ agent: reply, microphone, transcripts });
        expect(guarded.interrupts.length).toBeGreaterThan(0);
        expect(guarded.passed).toHaveLength(1);
        expect(guarded).toEqual(await hear({ agent: reply, microphone, transcripts, onPhone: true }));
      });

      it(`is heard over a returning echo, ${name}`, async () => {
        // The caller is the quieter of the two.
        const microphone = mixed(leak(3.2, 4.2, 0.12), startingAt(3900, speech(CALLER, words, 1800), 0.1), quiet);
        const { interrupts, passed } = await hear({ agent: reply, microphone, transcripts: [{ at: 5900, text: "step by step" }] });
        expect(passed).toHaveLength(1);
        // The interruption threshold of their own speech at the latest, not of the echo before it.
        expect(interrupts[0]).toBeGreaterThan(3900);
        expect(interrupts[0]).toBeLessThanOrEqual(3900 + VAD_INTERRUPTION_MS + 2 * STEP_MS);
      });
    }

    it("is heard right after an echo was dropped", async () => {
      const microphone = mixed(leak(3.2, 4.2), startingAt(4700, speech(CALLER, 23, 1000), 0.3), quiet);
      const { passed } = await hear({ agent: reply, microphone, transcripts: [{ at: 4500, text: "step by step" }, { at: 5900, text: "wait" }] });
      expect(passed).toEqual([{ type: FINAL_TRANSCRIPT, text: "wait" }]);
    });
  });

  it("tells an echo's late transcript from the caller who has begun to speak since", async () => {
    const microphone = mixed(leak(3.2, 4.2), startingAt(4600, speech(CALLER, 23, 1500), 0.3), quiet);
    const transcripts = [{ at: 5100, text: "step by step" }, { at: 6500, text: "wait a moment" }];
    const { interrupts, passed } = await hear({ agent: reply, microphone, transcripts });
    expect(passed).toEqual([{ type: FINAL_TRANSCRIPT, text: "wait a moment" }]);
    expect(interrupts[0]).toBeLessThanOrEqual(4600 + VAD_INTERRUPTION_MS + 2 * STEP_MS);
  });

  it("passes a caller too quiet for the detector, right after an echo", async () => {
    const echo = leak(3.2, 4.2).map((sample, i) => (i >= 4.2 * VOICE_RATE ? 0 : sample));
    const microphone = mixed(echo, startingAt(4600, speech(CALLER, 23, 500), 0.006), quiet);
    const transcripts = [{ at: 4500, text: "step by step" }, { at: 5400, text: "wait" }];
    expect((await hear({ agent: reply, microphone, transcripts })).passed).toEqual([{ type: FINAL_TRANSCRIPT, text: "wait" }]);
  });

  it("does not stretch one echo over transcript after transcript", async () => {
    const transcripts = [4500, 5200, 5900].map((at) => ({ at, text: "step" }));
    const echo = leak(3.2, 4.2).map((sample, i) => (i >= 4.2 * VOICE_RATE ? 0 : sample));
    expect((await hear({ agent: reply, microphone: mixed(echo, quiet), transcripts })).passed).toHaveLength(1);
  });

  it("passes a transcript nothing was heard for", async () => {
    expect((await hear({ agent: reply, microphone: quiet, transcripts: [{ at: 5000, text: "hello" }] })).passed).toHaveLength(1);
  });

  it("plays every frame unchanged and at once", async () => {
    const guard = createEchoGuard({ onPhone: () => false });
    const speaker = new Speaker();
    const frames = [0, 1, 2].map((i) => new AudioFrame(pcm16(reply, 1000 + i * STEP_MS, STEP_MS), VOICE_RATE, 1, (STEP_MS * VOICE_RATE) / 1000));
    const before = frames.map(({ data }) => data.slice());
    const output = guard.output(speaker);
    for (const frame of frames) await output.captureFrame(frame);
    expect(speaker.played).toEqual(frames);
    expect(speaker.played.map(({ data }) => data)).toEqual(before);
  });

  it("lets go of a detector that other calls share when the call ends", () => {
    const detector = new ScriptedVAD();
    const guard = createEchoGuard({ onPhone: () => false });
    const metrics = vi.fn();
    guard.vad(detector).on("metrics_collected", metrics);
    detector.emit("metrics_collected", {} as never);
    expect(metrics).toHaveBeenCalledTimes(1);
    guard.close();
    expect(detector.listenerCount("metrics_collected")).toBe(0);
  });
});

describe("the echo guard holding a reply for a sound that may be the caller", () => {
  beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => undefined));
  afterEach(() => void vi.restoreAllMocks());

  /** A guard fed one detector window at a time, and when it held and released the reply. */
  function listening(onPhone = false, wordsHeard = false) {
    let clock = 0;
    const calls: string[] = [];
    const guard = createEchoGuard({
      onPhone: () => onPhone,
      wordsHeard,
      now: () => clock,
      playout: {
        hold: () => (calls.push(`hold ${clock}`), true),
        release: () => void calls.push(`release ${clock}`),
      },
    });
    const detector = new ScriptedVAD();
    const stream = guard.vad(detector).stream();
    const frame = () => new AudioFrame(new Int16Array(512).fill(1000), VOICE_RATE, 1, 512);
    const windows = async (count: number, probability: number) => {
      for (let i = 0; i < count; i++) {
        clock += STEP_MS;
        detector.events.push({
          type: VADEventType.INFERENCE_DONE, samplesIndex: 0, timestamp: 0, speechDuration: 0, silenceDuration: 0, frames: [frame()], probability,
          inferenceDuration: 0, speaking: false, rawAccumulatedSilence: 0, rawAccumulatedSpeech: 0,
        });
        await stream.next();
      }
    };
    /** How long the reply was held the first time. */
    const heldMs = () => Number(calls[1]!.split(" ")[1]) - Number(calls[0]!.split(" ")[1]);
    return { calls, windows, guard, heldMs };
  }

  it("holds at the first window that may be speech, and releases once it has passed", async () => {
    const { calls, windows } = listening();
    await windows(3, 0.1);
    expect(calls).toEqual([]);
    await windows(2, 0.6);
    expect(calls).toEqual(["hold 128"]);
    await windows(10, 0.1);
    expect(calls).toEqual(["hold 128", expect.stringMatching(/^release /)]);
  });

  // A soft "Stopp" falls under the detector's threshold for six windows between its "St" and "opp".
  it("stays held over the gap inside a soft word", async () => {
    const { calls, windows } = listening();
    await windows(2, 0.6);
    await windows(6, 0.4);
    await windows(2, 0.9);
    expect(calls).toEqual(["hold 32"]);
  });

  it("stops holding after two sounds that stopped nothing", async () => {
    const { calls, windows } = listening();
    for (let i = 0; i < 3; i++) {
      await windows(2, 0.9);
      await windows(12, 0.1);
    }
    expect(calls.filter((call) => call.startsWith("hold"))).toHaveLength(2);
  });

  // A short or faint word stops nothing by its sound: only its transcript can, a second later.
  it("keeps a reply held for a voice past its end, for its transcript to cut it", async () => {
    const { calls, windows, heldMs } = listening();
    await windows(6, 0.9);
    await windows(30, 0.1);
    expect(calls).toHaveLength(1);
    await windows(20, 0.1);
    expect(calls).toHaveLength(2);
    expect(heldMs()).toBeGreaterThanOrEqual(1500);
    expect(heldMs()).toBeLessThanOrEqual(1536);
  });

  it("lets a voice that goes on forever go after a second and a half", async () => {
    const { calls, windows, heldMs } = listening();
    await windows(60, 0.9);
    expect(calls).toHaveLength(2);
    expect(heldMs()).toBeLessThanOrEqual(1536);
  });

  // With the noise guard on, speech-to-text's words decide what becomes of a held reply.
  it("holds a voice for a second at most where the words are read as they come", async () => {
    const { calls, windows, heldMs } = listening(false, true);
    await windows(60, 0.9);
    expect(calls).toHaveLength(2);
    expect(heldMs()).toBeGreaterThanOrEqual(1000);
    expect(heldMs()).toBeLessThanOrEqual(1032);
  });

  // A single word has ended long before its first words are written down, which can take over a second.
  it("waits a second and a half for the words of a voice that has ended", async () => {
    const { calls, windows, heldMs } = listening(false, true);
    await windows(20, 0.9);
    await windows(20, 0.1);
    expect(calls).toHaveLength(1);
    await windows(10, 0.1);
    expect(calls).toHaveLength(2);
    expect(heldMs()).toBeGreaterThanOrEqual(1500);
    expect(heldMs()).toBeLessThanOrEqual(1536);
  });

  it("lets the reply on when a voice that paused goes on after the second", async () => {
    const { calls, windows, heldMs } = listening(false, true);
    await windows(10, 0.9);
    await windows(24, 0.1);
    expect(calls).toHaveLength(1);
    await windows(1, 0.9);
    expect(calls).toHaveLength(2);
    expect(heldMs()).toBeLessThanOrEqual(1100);
  });

  it("keeps a reply held for stop words until their final cuts it, three seconds at most", async () => {
    const { calls, windows, guard, heldMs } = listening();
    await windows(6, 0.9);
    await windows(15, 0.1);
    guard.heardWords("stop");
    await windows(60, 0.1);
    expect(calls).toHaveLength(1);
    await windows(20, 0.1);
    expect(heldMs()).toBeGreaterThanOrEqual(3000);
    expect(heldMs()).toBeLessThanOrEqual(3032);
  });

  it("lets a held reply play on at once for other words, and not hold it again for the same sound", async () => {
    const { calls, windows, guard } = listening();
    await windows(20, 0.9);
    guard.heardWords("other");
    expect(calls).toEqual(["hold 32", "release 640"]);
    await windows(20, 0.9);
    expect(calls).toHaveLength(2);
    await windows(10, 0.1);
    await windows(1, 0.9);
    expect(calls[2]).toMatch(/^hold /);
  });

  it("holds a reply for stop words that no sound held, also after two empty holds", async () => {
    const { calls, windows, guard } = listening();
    for (let i = 0; i < 2; i++) {
      await windows(2, 0.9);
      await windows(12, 0.1);
    }
    calls.length = 0;
    await windows(2, 0.9);
    expect(calls).toEqual([]);
    guard.heardWords("stop");
    expect(calls).toEqual([expect.stringMatching(/^hold /)]);
    guard.close();
  });

  it("does nothing for words on a phone call, or for other words while the reply plays", () => {
    const phone = listening(true);
    phone.guard.heardWords("stop");
    const playing = listening();
    playing.guard.heardWords("other");
    expect([...phone.calls, ...playing.calls]).toEqual([]);
  });

  it.each([
    ["no more audio arrives", async () => undefined],
    ["the call closes", async (guard: { close(): void }) => guard.close()],
  ])("ends a hold when %s", async (_, then) => {
    vi.useFakeTimers();
    try {
      const { calls, windows, guard } = listening();
      await windows(2, 0.9);
      await then(guard);
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls.filter((call) => call.startsWith("release"))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a phone call alone", async () => {
    const { calls, windows } = listening(true);
    await windows(5, 0.9);
    expect(calls).toEqual([]);
  });
});

describe("the echo guard over a held reply", () => {
  beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => undefined));
  afterEach(() => void vi.restoreAllMocks());

  const PAUSE_MS = 2000;
  const DELAY_MS = 200;

  /**
   * The whole reply is queued at once, as a voice that generates faster than it speaks does, and
   * is paused at `PAUSE_MS`. Returns when the microphone, carrying `microphone`, first counts as
   * somebody speaking.
   */
  async function firstHeard(microphone: Float32Array, beside = false) {
    let clock = 0;
    const guard = createEchoGuard({ onPhone: () => false, now: () => clock });
    const detector = new ScriptedVAD();
    const stream = guard.vad(detector).stream();
    const output = guard.output(new Speaker());
    const queued = pcm16(reply);
    const audio = new AudioFrame(queued, VOICE_RATE, 1, queued.length);
    if (beside) guard.played(audio);
    else await output.captureFrame(audio);
    let paused = false;
    for (let ms = 0; ms < 3200; ms += STEP_MS) {
      clock = ms + STEP_MS;
      if (!paused && clock >= PAUSE_MS) {
        paused = true;
        output.pause();
      }
      const data = pcm16(microphone, ms, STEP_MS);
      const event: VADEvent = {
        type: VADEventType.INFERENCE_DONE, samplesIndex: 0, timestamp: 0, speechDuration: ms, silenceDuration: 0,
        frames: [new AudioFrame(data, VOICE_RATE, 1, data.length)], probability: data.reduce((sum, sample) => sum + sample ** 2, 0) / data.length > 60 ** 2 ? 1 : 0, inferenceDuration: 0,
        speaking: true, rawAccumulatedSilence: 0, rawAccumulatedSpeech: ms,
      };
      if (ms === 7 * STEP_MS) detector.events.push({ ...event, type: VADEventType.START_OF_SPEECH });
      detector.events.push(event);
      while (detector.events.length > 0) {
        const { value } = await stream.next();
        if (value!.type === VADEventType.INFERENCE_DONE && ms >= 1000 && value!.speechDuration >= VAD_INTERRUPTION_MS) return clock;
      }
    }
    return null;
  }

  it("takes a voice like the queued audio, which never played, for the caller", async () => {
    const at = await firstHeard(returned(reply, 0.25, () => DELAY_MS));
    expect(at).toBeGreaterThan(PAUSE_MS + DELAY_MS);
    expect(at!).toBeLessThan(PAUSE_MS + DELAY_MS + 500);
  });

  it("keeps taking the echo still on its way at the pause for the agent", async () => {
    const played = returned(reply, 0.25, () => DELAY_MS);
    played.fill(0, ((PAUSE_MS + 100 + DELAY_MS) * VOICE_RATE) / 1000);
    expect(await firstHeard(played)).toBeNull();
  });

  it("goes on taking the echo of audio played beside the paused reply for the agent", async () => {
    expect(await firstHeard(returned(reply, 0.25, () => DELAY_MS), true)).toBeNull();
  });
});

describe("an echo after an interrupted resumed reply", () => {
  beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => undefined));
  afterEach(() => void vi.restoreAllMocks());

  it.each([[31, 120, 2912], [57, 250, 3008]])(
    "does not pass an echo final for reply %i with %i ms return delay",
    async (words, delay, cutAt) => {
      const hold = 2048, resume = 2560, acknowledged = hold - 32 - 384 + 96;
      const source = speech(AGENT, words, 6000);
      const speaker = new Float32Array((4800 * VOICE_RATE) / 1000);
      for (let i = 0; i < speaker.length; i++) {
        const ms = (i * 1000) / VOICE_RATE;
        let position = -1;
        if (ms >= 416 && ms < hold + 96) position = ms - 416;
        else if (ms >= resume && ms < cutAt + 96) position = acknowledged + ms - resume;
        if (position >= 0 && position < 6000) speaker[i] = source[Math.floor((position * VOICE_RATE) / 1000)]!;
      }
      const microphone = returned(speaker, 0.18, () => delay);
      let clock = 0;
      const guard = createEchoGuard({ onPhone: () => false, now: () => clock });
      const detector = new ScriptedVAD();
      const stream = guard.vad(detector).stream();
      const output = guard.output(new Speaker());
      let speaking = false, speechDuration = 0, silenceDuration = 0, interrupted = false;
      const interruptions: number[] = [];
      let finalPassed: boolean | undefined;
      for (let ms = 0; ms < 4800; ms += STEP_MS) {
        clock = ms;
        if (ms === 32) {
          const data = pcm16(source);
          await output.captureFrame(new AudioFrame(data, VOICE_RATE, 1, data.length));
        }
        if (ms === hold) output.pause();
        if (ms === cutAt) output.clearBuffer();
        if (ms === resume) {
          output.resume();
          // This optional call reproduces the original failure when the same test is run
          // against the pre-rollback guard; the rollback no longer exposes `replayed`.
          const replay = (guard as typeof guard & { replayed?: (frame: AudioFrame) => void }).replayed;
          if (replay) {
            const data = pcm16(source, acknowledged);
            replay(new AudioFrame(data, VOICE_RATE, 1, data.length));
          }
        }
        const data = pcm16(microphone, ms, STEP_MS);
        const frame = guard.microphone(new AudioFrame(data, VOICE_RATE, 1, data.length));
        clock = ms + STEP_MS;
        const loud = frame.data.reduce((sum, sample) => sum + sample ** 2, 0) / frame.data.length > 60 ** 2;
        if (loud) speechDuration += STEP_MS;
        silenceDuration = loud ? 0 : silenceDuration + STEP_MS;
        const push = (type: VADEventType) => detector.events.push({
          type, samplesIndex: 0, timestamp: 0, speechDuration, silenceDuration, frames: [frame],
          probability: loud ? 1 : 0, inferenceDuration: 0, speaking,
          rawAccumulatedSilence: silenceDuration, rawAccumulatedSpeech: speechDuration,
        });
        if (loud && !speaking && speechDuration >= 2 * STEP_MS) {
          speaking = true;
          push(VADEventType.START_OF_SPEECH);
        }
        push(VADEventType.INFERENCE_DONE);
        if (silenceDuration >= 200) {
          if (speaking) push(VADEventType.END_OF_SPEECH);
          speaking = interrupted = false;
          speechDuration = 0;
        }
        while (detector.events.length) {
          const { value } = await stream.next();
          if (value!.type === VADEventType.INFERENCE_DONE && value!.speechDuration >= VAD_INTERRUPTION_MS && !interrupted) {
            interrupted = true;
            interruptions.push(clock);
          }
        }
        if (finalPassed === undefined && clock >= 4096) {
          const event: stt.SpeechEvent = {
            type: FINAL_TRANSCRIPT,
            alternatives: [{ language: "en" as never, text: "agent echo", startTime: 0, endTime: 0, confidence: 1 }],
          };
          finalBoundaryMs.set(event, 3996);
          finalPassed = guard.transcript(event).some((item) => item.type === FINAL_TRANSCRIPT);
        }
      }
      guard.close();
      expect(interruptions).toContain(cutAt);
      expect(finalPassed).toBe(false);
    },
  );
});
