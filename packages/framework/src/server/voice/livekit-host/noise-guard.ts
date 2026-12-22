// Keeps people further away from the caller's microphone from stopping the agent, on every call.
//
// A voice detector says whether there is speech, not whose: a colleague two desks away is speech
// as much as the caller. What the microphone tells them apart by is level, since the person
// holding the phone is close to it and anyone across the room arrives 12 dB or more below them.
// So while the agent's voice plays, the detector's speech counts towards an interruption only
// once it has lasted `minSpeechMs` at a level of `minLevelDb` dBFS or more: the median of the
// detector windows in that time, so one knock or keystroke does not lift it. Until then the detector's events say no speech has lasted, and LiveKit lets the reply
// play on. The rule is fixed: nothing about the call is learned.
//
// Words interrupt at any level: an interim transcript of two words or more, while the reply
// plays, stops it, so a caller too quiet for the level still can. Except an interim whose words
// are the start of the reply being spoken: that is the agent's own voice coming back, and it is
// dropped. Nothing else is held back: every final reaches the agent as it would without the
// guard, and no audio is muted, buffered or delayed, so speech-to-text still hears everything.

import { stt, VAD, VADEventType, voice, type metrics, type VADEvent, type VADStream } from "@livekit/agents";
import type { AudioFrame } from "@livekit/rtc-node";
import type { EchoGuard } from "./echo-guard.js";

/** How long speech over the agent's voice has to last at `minLevelDb` to interrupt it: four
 * 32 ms detector windows. A keystroke, a knock or one syllable from across the room is shorter. */
export const MIN_SPEECH_MS = 128;
/** The level, in dBFS, speech over the agent's voice has to reach over `minSpeechMs` to interrupt
 * it: the lower median of its detector windows. Measured on `noisy-microphone.test.tsx`, over
 * 128 ms: the caller reaches -20.4 dBFS or more (at the level they opened the call at, about
 * -14 dBFS, and 5 or 6 dB quieter), colleagues 12 dB and more below them -22.6 dBFS at most,
 * office noise -32.8 dBFS. */
export const MIN_LEVEL_DB = -21;
/** How many words an interim transcript needs to interrupt the reply at any level. */
export const MIN_INTERRUPT_WORDS = 2;
/** Windows kept from before the detector confirms speech, which it counts into the speech. */
const RECENT_WINDOWS = 16;

export type NoiseGuardOptions = {
  /** Default `MIN_SPEECH_MS`. */
  minSpeechMs?: number;
  /** Default `MIN_LEVEL_DB`. */
  minLevelDb?: number;
  /** Stops the reply playing now: what an interim of `MIN_INTERRUPT_WORDS` words or more does. */
  interrupt?: () => void;
};

/** The words of `text`, lower case and without punctuation. */
const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .map((word) => word.replace(/^'+|'+$/g, ""))
    .filter((word) => word.length > 0);

/** `words` are the first words of `reply`. */
const startsReply = (words: string[], reply: string) => {
  const spoken = wordsOf(reply);
  return words.length <= spoken.length && words.every((word, at) => word === spoken[at]);
};

type Window = { ms: number; db: number };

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

export function createNoiseGuard(options: NoiseGuardOptions = {}): EchoGuard {
  const minSpeechMs = options.minSpeechMs ?? MIN_SPEECH_MS;
  const minLevelDb = options.minLevelDb ?? MIN_LEVEL_DB;
  const closers: (() => void)[] = [];
  /** The detector streams of this call; the oldest one is the microphone (see echo-guard.ts). */
  const streams: VADStream[] = [];
  /** The agent's voice is playing. */
  let speaking = false;
  let recent: Window[] = [];
  /** The speech going on now, from the detector's start to its end, and whether it has lasted
   * `minSpeechMs` at `minLevelDb`. */
  let current: { windows: Window[]; loud: boolean } | null = null;
  /** The text of the reply being spoken, as far as it went to speech synthesis. */
  let replyText = "";

  const check = () => {
    if (current === null || current.loud) return;
    const level = levelOver(current.windows, minSpeechMs);
    if (level !== null && level >= minLevelDb) current.loud = true;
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
      check();
      return held(event);
    }
    if (event.type === VADEventType.END_OF_SPEECH) {
      const ended = held(event);
      current = null;
      return ended;
    }
    const window = windowOf(event.frames);
    recent.push(window);
    if (recent.length > RECENT_WINDOWS) recent = recent.slice(-RECENT_WINDOWS);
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
    vad: (vad) => new GuardedVad(vad),
    output: (output) => new GuardedOutput(output),
    reply(text) {
      replyText = "";
      return (async function* () {
        for await (const chunk of text) {
          replyText += chunk;
          yield chunk;
        }
      })();
    },
    transcript(event) {
      const interim = event.type === stt.SpeechEventType.INTERIM_TRANSCRIPT || event.type === stt.SpeechEventType.PREFLIGHT_TRANSCRIPT;
      if (!interim || !speaking) return [event];
      const words = wordsOf(event.alternatives?.[0]?.text ?? "");
      if (words.length < MIN_INTERRUPT_WORDS) return [event];
      if (startsReply(words, replyText)) return [];
      if (current !== null) current.loud = true;
      options.interrupt?.();
      return [event];
    },
    close() {
      for (const close of closers.splice(0)) close();
    },
  };
}

/** Both guards on one call: a detector event or a transcript either holds back stays back.
 * `first` sees every transcript, since it keeps track of the finals; `second` sees what `first`
 * kept, so it never acts on words `first` dropped. */
export function bothGuards(first: EchoGuard, second: EchoGuard): EchoGuard {
  return {
    vad: (vad) => first.vad(second.vad(vad)),
    output: (output) => first.output(second.output(output)),
    reply: (text) => {
      const inner = second.reply?.(text) ?? text;
      return first.reply?.(inner) ?? inner;
    },
    transcript: (event) => first.transcript(event).flatMap((kept) => second.transcript(kept)),
    close() {
      first.close();
      second.close();
    },
  };
}
