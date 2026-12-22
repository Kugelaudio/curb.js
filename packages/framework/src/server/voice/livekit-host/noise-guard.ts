// Keeps people further away from the caller's microphone from stopping the agent, on every call.
//
// A voice detector says whether there is speech, not whose, and speech-to-text writes down a
// colleague two desks away as readily as the caller: either stops a reply. What the caller's
// microphone tells them apart by is level. The person holding the phone is close to it, and
// anyone across the room arrives 12 dB or more below them. So the caller's own level is learned
// from what they say while the agent is quiet, and while the agent speaks, sound has to come
// within `MARGIN_DB` of it, for `NEAR_MS` in a row, to count as the caller: until it has, the
// detector's speech does not count towards an interruption, and a final is not answered.
//
// What a transcript is judged by is the speech behind it, from when it was heard: whether the
// agent's voice played over it, and whether the caller's level was known by then. When the
// transcript arrives says nothing about that: the caller's first answer may be written down
// after the next reply began, and a colleague's words over a reply after it ended.
//
// The detector's probability does not decide this. Over the agent's voice it misses a caller's
// short "stop" as often as a colleague's sentence, and level alone tells them apart.
//
// Until the caller has said something on their own, nothing is held back. No audio is muted,
// buffered or delayed: speech-to-text still hears everything.

import { stt, VAD, VADEventType, voice, type metrics, type VADEvent, type VADStream } from "@livekit/agents";
import type { AudioFrame } from "@livekit/rtc-node";
import { logInfo } from "../../log.js";
import type { EchoGuard } from "./echo-guard.js";

/** How far below the caller's speech level sound may be and still be the caller. Measured on
 * `noisy-microphone.test.tsx`: the caller's words, at their level or a quieter one, reach it for
 * 160 ms or more in a row; a colleague 12 dB below them for 64 ms at most. */
export const MARGIN_DB = 6;
/** How long sound has to stay within `MARGIN_DB` of the caller, in a row, to be them: three
 * 32 ms detector windows, so a keystroke, a knock or one loud syllable from across the room is
 * not enough. */
export const NEAR_MS = 96;
/** A detector window counts towards the caller's level from this probability on: where Silero,
 * once speech has started, keeps it going (its activation threshold less 0.15). */
const SPEECH_PROBABILITY = 0.4;
/** The shortest speech the caller's level is learned from. */
const LEARN_FROM_MS = 200;
/** The caller's level is the lower median of their last few stretches, so one shout, or the
 * agent's voice coming back loud just after a reply, does not move it, and a caller who does
 * get louder moves it once most of these were louder. */
const LEVELS_KEPT = 5;
/** Sound this far above the microphone's floor, heard while the agent was quiet, may be words
 * the detector missed: words after it are not held back. */
const SOUND_DB = 10;
/** How fast the floor follows a room getting louder, per detector window: about 1 dB a second.
 * It follows a quieter room at once. */
const FLOOR_RISE_DB = 0.03;
/** Windows kept from before the detector confirms speech, which it counts into the speech. */
const RECENT_WINDOWS = 16;

type Window = { ms: number; db: number; energy: number; samples: number; speech: boolean };
type Stretch = {
  /** The speech windows heard, for the stretch's level. */
  speechMs: number;
  energy: number;
  samples: number;
  /** Some of it was heard while the agent was speaking. */
  overReply: boolean;
  /** It came within `MARGIN_DB` of the caller for `NEAR_MS` in a row. */
  near: boolean;
  /** The caller's level was known when it began, so it was heard against it. */
  levelKnown: boolean;
};

/** The lower median: of two levels, the quieter one. */
const lowerMedian = (levels: number[]) => [...levels].sort((a, b) => a - b)[Math.floor((levels.length - 1) / 2)]!;

const decibels = (energy: number, samples: number) => (samples === 0 ? -Infinity : 10 * Math.log10(energy / samples + 1e-12));

function windowOf(frames: AudioFrame[], probability: number): Window {
  let energy = 0;
  let samples = 0;
  let ms = 0;
  for (const frame of frames) {
    for (const sample of frame.data) energy += (sample / 32768) ** 2;
    samples += frame.data.length;
    ms += (frame.samplesPerChannel / frame.sampleRate) * 1000;
  }
  return { db: decibels(energy, samples), ms, energy, samples, speech: probability >= SPEECH_PROBABILITY };
}

export type NoiseGuard = EchoGuard & {
  /** The caller's speech level the guard has learned, in dBFS, or null before they spoke. */
  callerLevel(): number | null;
};

export function createNoiseGuard(): NoiseGuard {
  const closers: (() => void)[] = [];
  /** The detector streams of this call; the oldest one is the microphone (see echo-guard.ts). */
  const streams: VADStream[] = [];
  let callerDb: number | null = null;
  /** The levels of the caller's last stretches heard while the agent was quiet. */
  let levels: number[] = [];
  /** The agent's voice is playing. */
  let speaking = false;
  /** The agent's voice played, against a known caller level, since the last final. */
  let playedSinceFinal = false;
  /** The microphone's level with nobody near it, in dBFS. */
  let floorDb = Infinity;
  /** Sound above the floor was heard while the agent was quiet, since the last final. */
  let quietSoundSinceFinal = false;
  /** The stretches of speech that ended since the last final. */
  let heard: Stretch[] = [];
  let recent: Window[] = [];
  /** How long the sound has been within `MARGIN_DB` of the caller, up to the last window. */
  let nearFor = 0;
  /** The speech going on now, from the detector's start to its end. */
  let current: Stretch | null = null;
  /** Sound near the caller's level was heard since the last final. */
  let nearSinceFinal = false;
  let interimShown = false;

  const isNear = (window: Window) => callerDb !== null && window.db >= callerDb - MARGIN_DB;
  /** While the agent speaks, speech that has not come near the caller is not theirs. */
  const holdBack = () => speaking && callerDb !== null && current !== null && current.levelKnown && !current.near;
  const held = (event: VADEvent): VADEvent => (holdBack() ? { ...event, speechDuration: 0 } : event);

  const add = (stretch: Stretch, window: Window) => {
    if (!window.speech) return;
    stretch.speechMs += window.ms;
    stretch.energy += window.energy;
    stretch.samples += window.samples;
  };

  const microphone = (event: VADEvent): VADEvent => {
    if (event.type === VADEventType.START_OF_SPEECH) {
      current = { speechMs: 0, energy: 0, samples: 0, overReply: speaking, near: false, levelKnown: callerDb !== null };
      // The detector confirms speech after some of it: count the windows it already heard.
      let counted = 0;
      let start = recent.length;
      while (start > 0 && counted < event.speechDuration) counted += recent[--start]!.ms;
      let run = 0;
      for (const window of recent.slice(start)) {
        add(current, window);
        run = isNear(window) ? run + window.ms : 0;
        if (run >= NEAR_MS) current.near = true;
      }
      return held(event);
    }
    if (event.type === VADEventType.END_OF_SPEECH) {
      const ended = held(event);
      if (current !== null && !current.overReply && current.speechMs >= LEARN_FROM_MS) {
        levels = [...levels, decibels(current.energy, current.samples)].slice(-LEVELS_KEPT);
        callerDb = lowerMedian(levels);
      }
      if (current !== null) heard.push(current);
      current = null;
      return ended;
    }
    const window = windowOf(event.frames, event.probability);
    recent.push(window);
    if (recent.length > RECENT_WINDOWS) recent = recent.slice(-RECENT_WINDOWS);
    nearFor = isNear(window) ? nearFor + window.ms : 0;
    if (!speaking && window.db >= floorDb + SOUND_DB) quietSoundSinceFinal = true;
    floorDb = Math.min(window.db, floorDb + FLOOR_RISE_DB);
    if (nearFor >= NEAR_MS) {
      nearSinceFinal = true;
      if (current !== null) current.near = true;
    }
    if (current === null) return event;
    if (speaking) current.overReply = true;
    add(current, window);
    return held(event);
  };

  class GuardedVad extends VAD {
    label: string;
    constructor(private readonly inner: VAD) {
      super(inner.capabilities);
      this.label = inner.label;
      const forward = (collected: metrics.VADMetrics) => void this.emit("metrics_collected", collected);
      inner.on("metrics_collected", forward);
      closers.push(() => inner.off("metrics_collected", forward));
    }
    override get minSilenceDuration(): number | null {
      return this.inner.minSilenceDuration;
    }
    stream(): VADStream {
      const stream = this.inner.stream();
      streams.push(stream);
      const left = () => {
        const at = streams.indexOf(stream);
        if (at < 0) return;
        streams.splice(at, 1);
        if (at === 0) current = null;
      };
      const next = stream.next.bind(stream);
      const close = stream.close.bind(stream);
      stream.next = async () => {
        const result = await next();
        if (result.done) {
          left();
          return result;
        }
        // A second stream on the same audio follows what the microphone's decided.
        return { done: false, value: streams[0] === stream ? microphone(result.value) : held(result.value) };
      };
      stream.close = () => {
        left();
        close();
      };
      return stream;
    }
  }

  const stopped = () => {
    speaking = false;
  };

  /** Everything since the last final the transcript's words can have come from was heard over
   * the agent's voice, against the caller's known level, and none of it came near that level.
   * Words that may have been heard while the agent was quiet go through: any speech the
   * detector heard then, however short, and any sound above the floor it did not call speech. */
  const background = () => {
    if (callerDb === null || nearSinceFinal || quietSoundSinceFinal) return false;
    const stretches = current === null ? heard : [...heard, current];
    if (stretches.some((stretch) => stretch.near || !stretch.levelKnown || !stretch.overReply)) return false;
    // Words the detector heard no speech under, with nothing but the floor while the agent was
    // quiet: they were said over it.
    return stretches.length > 0 || playedSinceFinal;
  };

  class GuardedOutput extends voice.AudioOutput {
    constructor(private readonly next: voice.AudioOutput) {
      super(next.sampleRate, next, { pause: true });
    }
    override async captureFrame(frame: AudioFrame): Promise<void> {
      await super.captureFrame(frame);
      speaking = true;
      if (callerDb !== null) playedSinceFinal = true;
      if (current !== null) current.overReply = true;
      await this.next.captureFrame(frame);
    }
    override flush(): void {
      super.flush();
      this.next.flush();
    }
    clearBuffer(): void {
      stopped();
      this.next.clearBuffer();
    }
    override onPlaybackFinished(event: Parameters<voice.AudioOutput["onPlaybackFinished"]>[0]): void {
      stopped();
      super.onPlaybackFinished(event);
    }
  }

  return {
    callerLevel: () => callerDb,
    vad: (vad) => new GuardedVad(vad),
    output: (output) => new GuardedOutput(output),
    transcript(event) {
      const final = event.type === stt.SpeechEventType.FINAL_TRANSCRIPT;
      const interim = event.type === stt.SpeechEventType.INTERIM_TRANSCRIPT || event.type === stt.SpeechEventType.PREFLIGHT_TRANSCRIPT;
      const text = event.alternatives?.[0]?.text?.trim();
      if ((!final && !interim) || !text) return [event];
      // Words over the agent's voice with nothing near the caller's level under them.
      const fromBackground = background();
      if (interim) {
        if (fromBackground) return [];
        interimShown = true;
        return [event];
      }
      // Speech still going on may get another final, about the rest of it.
      nearSinceFinal = current?.near ?? false;
      heard = [];
      playedSinceFinal = speaking && callerDb !== null;
      quietSoundSinceFinal = false;
      const shown = interimShown;
      interimShown = false;
      if (!fromBackground) return [event];
      logInfo("voice", `words over the agent with no sound within ${MARGIN_DB} dB of the caller's level: not a caller turn`);
      if (!shown) return [];
      return [{ ...event, type: stt.SpeechEventType.INTERIM_TRANSCRIPT, alternatives: [{ ...event.alternatives![0]!, text: "" }] }];
    },
    close() {
      for (const close of closers.splice(0)) close();
    },
  };
}

/** Both guards on one call: a detector event or a transcript either holds back stays back.
 * Each sees every transcript, since each keeps track of the finals. */
export function bothGuards(first: EchoGuard, second: EchoGuard): EchoGuard {
  return {
    vad: (vad) => first.vad(second.vad(vad)),
    output: (output) => first.output(second.output(output)),
    transcript(event) {
      const a = first.transcript(event);
      const b = second.transcript(event);
      return a.length === 1 && a[0] === event ? b : a;
    },
    close() {
      first.close();
      second.close();
    },
  };
}
