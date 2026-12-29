// Keeps people further away from the caller's microphone from stopping the agent, on calls that
// turn it on (`noiseGuard`, or `VOICE_NOISE_GUARD=1`). Off by default: a call without it
// interrupts exactly as it would with no guard here.
//
// A voice detector says whether there is speech, not whose: a colleague two desks away is speech
// as much as the caller. What the microphone tells them apart by is level, since the person
// holding the phone is close to it and anyone across the room arrives well below them. So while
// the agent's voice plays, the detector's speech counts towards an interruption only once it has
// lasted `minSpeechMs` at the caller's threshold or more: the median of the detector windows in
// that time, so one knock or keystroke does not lift it. Until then the detector's events say no
// speech has lasted, and LiveKit lets the reply play on.
//
// The threshold follows the caller. Each final the guard lets through is a turn of theirs, and
// the median level of the windows in it that are speech joins a running estimate of how loud they
// speak (the mean of the last `CALLER_TURNS` turns). The threshold is that estimate less `marginDb`, and never above
// `minLevelDb`: a caller who has spoken at -25 dBFS before still stops the reply at -25 dBFS, and
// before their first turn the threshold is `minLevelDb`.
//
// A final whose audio overlapped the reply is judged by that audio, from the previous final to
// it: if no `minSpeechMs` of it over the reply reached the threshold and the detector heard no
// speech start in it while the reply was not playing, nobody near the phone said it (a colleague
// across the room over the reply, then silence or room tone until the final), and the agent never
// sees it, unless it says to stop (below). Every other transcript goes through as it would without
// the guard; no audio is muted, buffered or delayed.
//
// The guard never mutes, but where the call can hold its audio (echo-guard.ts) a sound over the
// reply pauses it at once, and speech-to-text's words decide what happens to it: a stop word only
// shows 0.7 s or so after it began, so a reply that waited for it would be heard to run on. The
// guard says what the words are (`heardWords`): stop words keep the reply paused until their
// final cuts it, and other words, or a final it drops, let it play on.
//
// Level cannot tell a caller who drops their voice to say "stop" from somebody across the room,
// so what they said does: a final that is nothing but stop words ("Stopp", "warte mal", "hold
// on") goes through at any level, and LiveKit stops the reply at it. A sentence with such a word
// in it does not. Speech-to-text can hear a short word right at first and wrong later (Kugel
// hears "Warte" and then writes "Valter", in the last interim already), so any interim of the
// same speech that was only stop words counts too, when the final has no more words than it.
// Such a final is no turn to learn the caller's level from.
//
// Known limits, to be tuned on real recordings:
// - A caller who speaks much more quietly than they have so far, over the reply, is taken for
//   someone further away, unless they only say to stop: the reply plays on and the final is
//   dropped. A stop word cuts the reply at its final, a second or so after it was said; only a
//   call that can hold its audio (not a phone line or a plain LiveKit room) goes quiet before.
// - A misheard first interim of two words or more resumes a reply that a stop word had paused.
// - Stop words are known in English and German only.
// - Somebody further away who says nothing but a stop word stops the reply too.
// - Somebody further away talking over the reply, or a babble of voices, pauses it until words are
//   known, at most 1 s while the sound goes on and 1.5 s for a short one that has ended.
// - Distant speech louder than the threshold interrupts and is answered.
// - Interims are not held back; only finals are.

import { stt, VAD, VADEventType, voice, type metrics, type VADEvent, type VADStream } from "@livekit/agents";
import type { AudioFrame } from "@livekit/rtc-node";
import type { EchoGuard } from "./echo-guard.js";
import type { GuardTrace } from "../guard-trace.js";
import { stopPhraseDistance } from "./stop-distance.js";

/** How long speech over the agent's voice has to last at `minLevelDb` to interrupt it: four
 * 32 ms detector windows. A keystroke, a knock or one syllable from across the room is shorter. */
export const MIN_SPEECH_MS = 128;
/** The level, in dBFS, speech over the agent's voice has to reach over `minSpeechMs` to interrupt
 * it: the lower median of its detector windows. Measured on `noisy-calls.tsx`, over
 * 128 ms: the caller reaches -20.4 dBFS or more (at the level they opened the call at, about
 * -14 dBFS, and 5 or 6 dB quieter), colleagues 12 dB and more below them -22.6 dBFS at most,
 * office noise -32.8 dBFS. */
export const MIN_LEVEL_DB = -21;
/** How far below the caller's own level, in dB, speech over the reply still counts as theirs.
 * Colleagues 12 dB below the caller reach 8.6 dB below them over 128 ms (see `MIN_LEVEL_DB`). */
export const CALLER_MARGIN_DB = 7;
/** The caller's turns their level is averaged over. */
const CALLER_TURNS = 5;
/** Windows kept since the last final for the level of the caller's turn: 32 s of them. */
const SPAN_WINDOWS = 1000;
/** A window whose speech probability is above this is speech. The others a detector counts into a
 * stretch of speech are its pauses and trailing silence, which say nothing of how loud someone is. */
const VOICED_PROBABILITY = 0.5;
/** Windows kept from before the detector confirms speech, which it counts into the speech. */
const RECENT_WINDOWS = 16;

/** The words that tell the agent to stop, in English and German. */
const STOP_WORDS = new Set(["stop", "stopp", "halt", "wait", "warte", "wart", "warten", "moment", "second", "sec", "minute", "sekunde"]);
/** The words people put around one. */
const AROUND_STOP = new Set(["a", "one", "just", "it", "please", "hey", "no", "ok", "okay", "nein", "bitte", "mal", "kurz", "sie", "ein", "eine", "einen"]);

const wordsOf = (text: string): string[] => text.toLowerCase().replace(/\b(hold|hang) on\b/g, "wait").match(/[\p{L}\p{N}]+/gu) ?? [];

/** Whether `text` has enough besides stop words that no reply should stay paused for it: two words,
 * since a first interim can mishear a short stop word as one other word. */
const saysMore = (text: string): boolean => wordsOf(text).filter((word) => !STOP_WORDS.has(word) && !AROUND_STOP.has(word)).length >= 2;

/** What a transcript's words mean for a reply paused while it was made. */
export type HeardWords = "stop" | "other";

/** Whether `text` says to stop and nothing else. */
function asksToStop(text: string): boolean {
  const words = wordsOf(text);
  return words.some((word) => STOP_WORDS.has(word)) && words.every((word) => STOP_WORDS.has(word) || AROUND_STOP.has(word));
}

export type NoiseGuardOptions = {
  /** Default `MIN_SPEECH_MS`. */
  minSpeechMs?: number;
  /** Default `MIN_LEVEL_DB`: the threshold before the caller's first turn, and its highest. */
  minLevelDb?: number;
  /** Default `CALLER_MARGIN_DB`. */
  marginDb?: number;
};

/** A speech level the guard measured while the agent's voice played, over `minSpeechMs`, and the
 * threshold it had to reach then, in dBFS. */
export type ReplyLevel = { speechDbfs: number; thresholdDbfs: number };

export type NoiseGuard = EchoGuard & {
  /** The level speech over the agent's voice has to reach now, in dBFS. */
  thresholdDbfs(): number;
};

const round = (db: number) => Math.round(db * 10) / 10;

type Window = { ms: number; db: number };
/** A detector window since the last final, and whether it is speech itself, not only part of a
 * stretch the detector called speech. */
type Heard = Window & { voiced: boolean };

function windowOf(frames: AudioFrame[]): Window {
  let energy = 0;
  let samples = 0;
  let ms = 0;
  for (const frame of frames) {
    for (const sample of frame.data) energy += (sample / 32768) ** 2;
    samples += frame.data.length;
    ms += (frame.samplesPerChannel / frame.sampleRate) * 1000;
  }
  return { ms, db: samples === 0 || energy === 0 ? -Infinity : 10 * Math.log10(energy / samples) };
}

/** The level of the last `ms` of `windows`, in dBFS: the lower median of theirs, so most of them
 * reach it, and at least the last one. Null when they are shorter. */
function levelOver(windows: readonly Window[], ms: number): number | null {
  const levels: number[] = [];
  let covered = 0;
  for (let at = windows.length - 1; at >= 0 && (covered < ms || levels.length === 0); at--) {
    covered += windows[at]!.ms;
    levels.push(windows[at]!.db);
  }
  if (covered < ms) return null;
  return levels.sort((a, b) => a - b)[Math.floor((levels.length - 1) / 2)]!;
}

export function createNoiseGuard(
  options: NoiseGuardOptions = {},
  /** Told the level of each window the detector calls speech while the agent's voice plays, for
   * the call's record. The guard does not know which reply is playing: the listener does. */
  overReplyLevel?: (level: ReplyLevel) => void,
  /** Told what the words of a transcript mean for a paused reply (echo-guard.ts). */
  heardWords?: (words: HeardWords) => void,
  trace?: GuardTrace,
): NoiseGuard {
  const minSpeechMs = options.minSpeechMs ?? MIN_SPEECH_MS;
  const minLevelDb = options.minLevelDb ?? MIN_LEVEL_DB;
  const marginDb = options.marginDb ?? CALLER_MARGIN_DB;
  const closers: (() => void)[] = [];
  /** The detector streams of this call; the oldest one is the microphone (see echo-guard.ts). */
  const streams: VADStream[] = [];
  /** The agent's voice is playing. */
  let speaking = false;
  let recent: Window[] = [];
  /** The speech going on now, from the detector's start to its end, and whether it has lasted
   * `minSpeechMs` at the threshold. */
  let current: { windows: Window[]; loud: boolean } | null = null;
  /** The levels of the caller's last turns, in dBFS. */
  const turns: number[] = [];
  /** What the microphone heard since the last final (its last `SPAN_WINDOWS`), whether the reply
   * played over any of it, whether `minSpeechMs` of it over the reply reached the threshold, and
   * whether the detector heard speech in it that started while no reply played. */
  let span: Heard[] = [];
  let spanReplying = false;
  let spanLoud = false;
  let spanSpeechOffReply = false;
  /** The last windows heard while the reply has been playing without a break. */
  let overReply: Window[] = [];
  /** The most words of an interim that only said to stop, in the speech going on; 0 for none. */
  let stopWords = 0;
  let lastProbability: number | null = null;
  let lastLevelDbfs: number | null = null;

  const threshold = () => (turns.length === 0 ? minLevelDb : Math.min(minLevelDb, turns.reduce((a, b) => a + b, 0) / turns.length - marginDb));
  const check = () => {
    if (current === null || current.loud) return;
    const level = levelOver(current.windows, minSpeechMs);
    if (level !== null && level >= threshold()) {
      current.loud = true;
      trace?.("noise_decision", { reason: "level_reached", probability: lastProbability, levelDbfs: Number.isFinite(level) ? round(level) : null, thresholdDbfs: round(threshold()) });
    }
  };
  /** Whether the speech-to-text's final belongs to the caller, by the audio since the last one. */
  const judgeFinal = (): boolean => {
    const heard = span;
    const caller = !spanReplying || spanLoud || spanSpeechOffReply;
    span = [];
    spanReplying = spanLoud = spanSpeechOffReply = false;
    if (!caller) return false;
    const voiced = heard.filter((window) => window.voiced && Number.isFinite(window.db));
    // Less than that is what a second final of one turn is left with, not a turn of its own.
    if (voiced.length > 0 && voiced.reduce((ms, window) => ms + window.ms, 0) >= minSpeechMs) {
      const speech = voiced.map((window) => window.db);
      turns.push(speech.sort((a, b) => a - b)[Math.floor((speech.length - 1) / 2)]!);
      if (turns.length > CALLER_TURNS) turns.shift();
    }
    return true;
  };
  /** While the agent speaks, speech counts only once it has been loud for long enough, so none
   * counts before the detector has confirmed it. */
  const held = (event: VADEvent): VADEvent => (speaking && !current?.loud ? { ...event, speechDuration: 0 } : event);

  const microphone = (event: VADEvent): VADEvent => {
    if (event.type === VADEventType.START_OF_SPEECH) {
      // The detector confirms speech after some of it: count the windows it already heard.
      let counted = 0;
      let start = recent.length;
      while (start > 0 && counted < event.speechDuration) counted += recent[--start]!.ms;
      current = { windows: recent.slice(start), loud: false };
      if (!speaking) spanSpeechOffReply = true;
      check();
      return held(event);
    }
    if (event.type === VADEventType.END_OF_SPEECH) {
      const ended = held(event);
      current = null;
      return ended;
    }
    const window = windowOf(event.frames);
    if (trace) {
      lastProbability = event.probability;
      lastLevelDbfs = Number.isFinite(window.db) ? round(window.db) : null;
    }
    recent.push(window);
    if (recent.length > RECENT_WINDOWS) recent = recent.slice(-RECENT_WINDOWS);
    span.push({ ...window, voiced: event.probability > VOICED_PROBABILITY });
    if (span.length > SPAN_WINDOWS) span.shift();
    if (speaking) {
      // The microphone's level over the reply alone, speech or not: a word too short for the
      // detector to confirm still counts, and the end of a turn before the reply does not.
      spanReplying = true;
      overReply.push(window);
      if (overReply.length > RECENT_WINDOWS) overReply.shift();
      const level = levelOver(overReply, minSpeechMs);
      if (level !== null && level >= threshold()) spanLoud = true;
      if (current !== null && level !== null && Number.isFinite(level)) {
        overReplyLevel?.({ speechDbfs: round(level), thresholdDbfs: round(threshold()) });
      }
    } else overReply = [];
    if (current === null) return held(event);
    current.windows.push(window);
    check();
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

  class GuardedOutput extends voice.AudioOutput {
    constructor(private readonly next: voice.AudioOutput) {
      super(next.sampleRate, next, { pause: true });
    }
    override async captureFrame(frame: AudioFrame): Promise<void> {
      await super.captureFrame(frame);
      speaking = true;
      await this.next.captureFrame(frame);
    }
    override flush(): void {
      super.flush();
      this.next.flush();
    }
    clearBuffer(): void {
      speaking = false;
      this.next.clearBuffer();
    }
    override onPlaybackFinished(event: Parameters<voice.AudioOutput["onPlaybackFinished"]>[0]): void {
      speaking = false;
      super.onPlaybackFinished(event);
    }
  }

  return {
    thresholdDbfs: () => round(threshold()),
    vad: (vad) => new GuardedVad(vad),
    output: (output) => new GuardedOutput(output),
    transcript(event) {
      const text = event.alternatives?.[0]?.text ?? "";
      if (event.type !== stt.SpeechEventType.FINAL_TRANSCRIPT) {
        if (event.type === stt.SpeechEventType.INTERIM_TRANSCRIPT || event.type === stt.SpeechEventType.PREFLIGHT_TRANSCRIPT) {
          // An empty one takes back what was shown: the echo guard found the agent's own voice. No
          // final will then cut a reply those words paused.
          if (!text) {
            if (stopWords > 0) heardWords?.("other");
            stopWords = 0;
          } else if (asksToStop(text)) {
            stopWords = Math.max(stopWords, wordsOf(text).length);
            heardWords?.("stop");
          } else if (saysMore(text)) heardWords?.("other");
        } else if (event.type === stt.SpeechEventType.START_OF_SPEECH) stopWords = 0;
        return [event];
      }
      const finalWords = wordsOf(text);
      const words = finalWords.length;
      const stop = asksToStop(text) || (words > 0 && words <= stopWords);
      const takenBack = words === 0 && stopWords > 0;
      stopWords = 0;
      // Judge every final, also one that goes through as a stop: the next is judged from here on.
      const passes = judgeFinal() || stop;
      if (trace) trace("noise_decision", { reason: "final", passes, stop, wordCount: (text.match(/[\p{L}\p{N}]+/gu) ?? []).length, stopPhraseDistance: stopPhraseDistance(finalWords, STOP_WORDS, AROUND_STOP), probability: lastProbability, levelDbfs: lastLevelDbfs, thresholdDbfs: round(threshold()) });
      if (!passes || takenBack) heardWords?.("other");
      return passes ? [event] : [];
    },
    close() {
      for (const close of closers.splice(0)) close();
    },
  };
}

/** Both guards on one call: a detector event or a transcript either holds back stays back.
 * `first` sees every transcript, since it keeps track of the finals. */
export function bothGuards(first: EchoGuard, second: EchoGuard): EchoGuard {
  return {
    vad: (vad) => first.vad(second.vad(vad)),
    output: (output) => first.output(second.output(output)),
    transcript: (event) => first.transcript(event).flatMap((kept) => second.transcript(kept)),
    close() {
      first.close();
      second.close();
    },
  };
}
