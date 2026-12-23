// Keeps the agent from taking its own returning voice for the caller, on a browser or app call.
//
// Two things let a caller in: a voice detector that confirms sustained speech, which stops
// the reply, and a transcript, which stops it too and is answered as a turn. Both are asked
// here whether the audio behind them was the agent (`echo-matcher.ts`), and are held back only
// when all of it was. No audio is muted, buffered or delayed, so speech-to-text still hears
// everything, and a caller who starts talking over an echo counts from the moment they do.
//
// A phone line cancels its own echo and is left alone.

import { performance } from "node:perf_hooks";
import { stt, VAD, VADEventType, voice, type metrics, type VADEvent, type VADStream } from "@livekit/agents";
import type { AudioFrame } from "@livekit/rtc-node";
import { logInfo } from "../../log.js";
import { finalBoundaryMs } from "./turn-boundary.js";
import { EchoMatcher, type EchoVerdict } from "./echo-matcher.js";

/** Start classifying a possible echo before the first frame that can stop playout. */
const CHECK_FROM_MS = 192;
/** Seven 32 ms Silero frames. The detector notices a word like "Stopp" only 150 ms in, and the
 * cut still has to reach the caller's speaker: at nine frames that took over 400 ms. Recorded
 * office and road noise is no speech to the detector at all, and talk in a café goes on for more
 * than nine frames, so the two frames fewer let no more of it through. */
export const VAD_INTERRUPTION_MS = 224;
/** The detector reports speech this long after it began, on top of the duration it states. */
const ONSET_MS = 64;
/** Speech-to-text may split what it heard into several finals. One with no audio of its own
 * belongs to the final before it, when that was this recent. */
const SAME_SPEECH_MS = 1000;
/** With more sound than this it is not without audio: a caller too quiet for the detector. */
const QUIET_SPEECH_MS = 100;
/** A transcript takes a pause and a while to arrive. One that comes this soon after somebody
 * began to speak is about what was heard before that. */
const LATE_FINAL_MS = 1000;

export type EchoGuard = {
  /** `vad`, whose speech does not count towards an interruption while it is the agent's own. */
  vad(vad: VAD): VAD;
  /** `output`, with what it plays remembered as what may come back. */
  output(output: voice.AudioOutput): voice.AudioOutput;
  /** The transcript events to go on with: none for the agent's own words. */
  transcript(event: stt.SpeechEvent): stt.SpeechEvent[];
  /** The call is over. */
  close(): void;
};

export function createEchoGuard(options: {
  /** Read all the time: whoever is on the call may only be known once it runs. */
  onPhone: () => boolean;
  /** The call's clock in milliseconds. */
  now?: () => number;
}): EchoGuard {
  const now = options.now ?? (() => performance.now());
  const matcher = new EchoMatcher(now);
  const closers: (() => void)[] = [];
  /** The detector streams of this call. Speech-to-text without streaming runs a second one on
   * the same audio, which must not be heard twice: the oldest one is the microphone. */
  const streams: VADStream[] = [];
  /** When the speech going on now began, or null in silence. */
  let speechSince: number | null = null;
  /** Audio from here on has had no final yet. */
  let undecidedSince = 0;
  /** The last final came while its speech was still going on, so that speech may get another. */
  let finalMidSpeech = false;
  /** The next frame of agent audio begins a reply. */
  let replyEnded = true;
  let lastFinal: { at: number; verdict: EchoVerdict } | null = null;
  /** An interim transcript is on screen that no final has settled. */
  let interimShown = false;

  const listen = (stream: VADStream, event: VADEvent): VADEvent => {
    if (options.onPhone()) return event;
    const microphone = streams[0] === stream;
    if (event.type === VADEventType.START_OF_SPEECH) {
      if (microphone) speechSince = now() - event.speechDuration - ONSET_MS;
    } else if (event.type === VADEventType.END_OF_SPEECH) {
      if (microphone) speechSince = null;
    } else {
      if (microphone) {
        for (const frame of event.frames) matcher.heard(frame.data, frame.sampleRate, frame.channels, event.probability);
      }
      if (speechSince !== null && event.speechDuration >= CHECK_FROM_MS && matcher.evidence(speechSince).verdict === "echo") {
        return { ...event, speechDuration: 0 };
      }
    }
    return event;
  };

  class GuardedVad extends VAD {
    label: string;
    constructor(private readonly inner: VAD) {
      super(inner.capabilities);
      this.label = inner.label;
      // A detector is shared by the calls of a runner, so this call lets go of it at its end.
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
        if (at === 0) speechSince = null;
      };
      const next = stream.next.bind(stream);
      const close = stream.close.bind(stream);
      stream.next = async () => {
        const result = await next();
        if (!result.done) return { done: false, value: listen(stream, result.value) };
        left();
        return result;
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
      // A reply answers the finals before it: what is heard from here on is not their rest.
      if (replyEnded && finalMidSpeech) {
        undecidedSince = now();
        finalMidSpeech = false;
      }
      replyEnded = false;
      if (!options.onPhone()) matcher.played(frame.data, frame.sampleRate, frame.channels);
      await this.next.captureFrame(frame);
    }
    override flush(): void {
      super.flush();
      replyEnded = true;
      this.next.flush();
    }
    clearBuffer(): void {
      matcher.cut();
      replyEnded = true;
      this.next.clearBuffer();
    }
    override pause(): void {
      matcher.pause();
      super.pause();
    }
    override resume(): void {
      matcher.resume();
      super.resume();
    }
  }

  return {
    vad: (vad) => new GuardedVad(vad),
    output: (output) => new GuardedOutput(output),
    transcript(event) {
      const final = event.type === stt.SpeechEventType.FINAL_TRANSCRIPT;
      const interim = event.type === stt.SpeechEventType.INTERIM_TRANSCRIPT || event.type === stt.SpeechEventType.PREFLIGHT_TRANSCRIPT;
      const text = event.alternatives?.[0]?.text?.trim();
      if ((!final && !interim) || !text || options.onPhone()) return [event];

      if (interim) {
        const evidence = matcher.evidence(undecidedSince);
        if (evidence.verdict === "echo") return [];
        interimShown = true;
        return [event];
      }
      // Prefer the original turn to a guess about which utterance is still
      // in progress. Never rewind into a turn we have already handled.
      const stamp = finalBoundaryMs.get(event);
      const boundary = stamp !== undefined && stamp > undecidedSince && stamp <= now() ? stamp : undefined;
      const speaking = boundary === undefined ? matcher.speakingSince() : null;
      const late =
        speaking !== null && now() - speaking < LATE_FINAL_MS && matcher.evidence(undecidedSince, speaking).verdict !== "silence";
      const end = late ? speaking : boundary;
      let evidence = matcher.evidence(undecidedSince, end);
      // A second pass through a phone or browser audio processor distorts the
      // returning speech. Only try the extra comparison on a final phrase.
      // Keep short commands like “stop” and transcripts without clear word
      // boundaries on the original, more conservative path.
      if (evidence.verdict === "caller" && text.split(/\s+/u).filter((word) => /[\p{L}\p{N}]/u.test(word)).length >= 2) {
        evidence = matcher.evidence(undecidedSince, end, true);
      }
      let { verdict } = evidence;
      if (verdict !== "silence") lastFinal = { at: now(), verdict };
      else if (lastFinal !== null && now() - lastFinal.at < SAME_SPEECH_MS && matcher.audibleMs(undecidedSince) <= QUIET_SPEECH_MS) {
        verdict = lastFinal.verdict;
      }
      undecidedSince = boundary ?? (late ? speaking : (speechSince ?? now()));
      finalMidSpeech = boundary === undefined && !late && speechSince !== null;
      const shown = interimShown;
      interimShown = false;
      if (verdict !== "echo") return [event];
      logInfo("voice", `the agent's own voice came back (${evidence.echoMs} ms of it, ${evidence.lagsMs.join("/")} ms after it played): not a caller turn`);
      // LiveKit and the page keep the last interim until something replaces it.
      if (!shown) return [];
      return [{ ...event, type: stt.SpeechEventType.INTERIM_TRANSCRIPT, alternatives: [{ ...event.alternatives![0], text: "" }] }];
    },
    close() {
      for (const close of closers.splice(0)) close();
    },
  };
}
