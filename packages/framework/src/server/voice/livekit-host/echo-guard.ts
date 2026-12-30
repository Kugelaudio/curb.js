// Keeps the agent from taking its own returning voice for the caller, on a browser or app call.
//
// Two things let a caller in: a voice detector that confirms sustained speech, which stops
// the reply, and a transcript, which stops it too and is answered as a turn. Both are asked
// here whether the audio behind them was the agent (`echo-matcher.ts`), and are held back only
// when all of it was. A caller who starts talking over an echo counts from the moment they do.
//
// On a call whose audio passes through this process (`microphone`), two more things happen.
// The agent's voice is taken out of what the detector and speech-to-text hear
// (`echo-canceller.ts`), while the matcher goes on hearing the microphone as it came: it can
// no longer place an echo once most of it is gone. And the reply is held at the first sign of
// speech, so that it is silent long before the detector is sure; if no speech follows, it plays
// on from the same sample.
//
// A phone line cancels its own echo and is left alone.

import { performance } from "node:perf_hooks";
import { stt, VAD, VADEventType, voice, type metrics, type VADEvent, type VADStream } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { logInfo } from "../../log.js";
import { finalBoundaryMs } from "./turn-boundary.js";
import { EchoCanceller } from "./echo-canceller.js";
import { EchoMatcher, type EchoEvidence, type EchoVerdict } from "./echo-matcher.js";
import type { GuardTrace } from "../guard-trace.js";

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

/** The detector's probability from which a reply is held: its own threshold for speech. */
const HOLD_PROBABILITY = 0.55;
/** ... and no hold where cancellation took more than this much of the window's energy away: what
 * the detector hears there is what is left of the agent. */
const HOLD_SHARE = 0.25;
/** A held reply plays on after this long without another such window. Short: the caller hears a
 * gap this long, and the way there and back of an echo on top of it. Not shorter: a soft "Stopp"
 * stays under the threshold for 180 ms between its "St" and "opp", and a reply that played on there
 * was heard again until the word interrupted it. */
const RELEASE_AFTER_MS = 224;
/** ... and at the latest after this long, when nothing has interrupted it: what keeps the
 * detector up then is not somebody stopping the agent. */
const MAX_HOLD_MS = 1000;
/** A held sound with this much voice that is not the agent's echo is somebody speaking. Such a
 * reply does not play on in a gap: it stays held for `MAX_VOICE_HOLD_MS`, so that the transcript
 * of a word too short or faint for the detector to interrupt on can still cut it. */
const HELD_VOICE_MS = 150;
/** Time enough for that transcript. A silence of 2 s sounds like the agent stopped, and a hold can
 * run into the pause between two sentences. Where the noise guard reads the words as they come
 * (`heardWords`), a voice still going at `MAX_HOLD_MS` lets the reply on, so that the talk of a
 * café does not keep it quiet. One that has ended, as a single word has, is still waited for in
 * full: its first words can take longer than that. */
const MAX_VOICE_HOLD_MS = 1500;
/** A reply held for words that say to stop waits this long for the final that cuts it, which
 * comes 1 to 2.5 s after the word. */
const MAX_STOP_HOLD_MS = 3000;
/** How long before the hold the voice may have begun. */
const HELD_ONSET_MS = 200;
/** A reply held this often for speech that stopped nothing is held no more: an echo cancellation
 * cannot reach would otherwise break it up to its end. */
const MAX_EMPTY_HOLDS = 2;
/** Raw microphone samples kept for the matcher while the detector is behind. */
const MAX_RAW = 2 * 16_000;

const energy = (data: Int16Array) => data.reduce((sum, sample) => sum + sample ** 2, 0);
const traceEvidence = (e: EchoEvidence) => ({ verdict: e.verdict, lagsMs: e.lagsMs, echoMs: e.echoMs,
  unexplainedMs: e.unexplainedMs, windowFromMs: e.windowFromMs, windowToMs: e.windowToMs });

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
  /** Holds the reply playing now, and lets it go on. `hold` is false when it did not. */
  playout?: { hold(): boolean; release(): void };
  /** The noise guard reads the words as they come and says what they are (`heardWords`). */
  wordsHeard?: boolean;
  trace?: GuardTrace;
}): EchoGuard & {
  /** What speech-to-text has of the sound going on, where the noise guard judges it: `"stop"` for
   * words that only say to stop, which hold the reply until their final cuts it, `"other"` for
   * words the held reply need not wait for, which lets it play on. */
  heardWords(words: "stop" | "other"): void;
  /** Takes the agent's voice out of a frame of the caller's microphone, mono at 16 kHz. Every
   * frame the session hears must come through here once this is used. */
  microphone(frame: AudioFrame): AudioFrame;
  /** `frame` is being played to the caller beside `output`, and may come back as it does. */
  played(frame: AudioFrame): void;
  /** What `played` was given and has not played yet will not. */
  cutPlayed(): void;
} {
  const now = options.now ?? (() => performance.now());
  const matcher = new EchoMatcher(now);
  let canceller: EchoCanceller | null = null;
  /** The microphone before cancellation, not yet heard by the matcher. */
  const raw: Int16Array[] = [];
  let rawLength = 0;
  /** When the reply was held and the detector last heard speech, whether what it heard is a
   * voice (`HELD_VOICE_MS`), and whether its words said to stop; null while the reply plays. */
  let hold: { since: number; heardAt: number; voice: boolean; stop: boolean } | null = null;
  /** A hold ran out: no other until the detector has been quiet since this. */
  let holdSpent: number | null = null;
  /** Ends a hold when no window of audio does: a muted or departed caller sends none. */
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  /** Holds of the reply playing now that ended without cutting it. */
  let emptyHolds = 0;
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
  /** When what `played` was given ends: it plays on beside a paused reply. */
  let besideUntil = 0;
  /** The next frame of agent audio begins a reply. */
  let replyEnded = true;
  let lastFinal: { at: number; verdict: EchoVerdict } | null = null;
  /** An interim transcript is on screen that no final has settled. */
  let interimShown = false;
  let detectorProbability: number | null = null;
  let detectorLevelDbfs: number | null = null;
  const traceDecision = (event: string, reason: string) => {
    if (!options.trace) return;
    const evidence = matcher.evidence(hold ? hold.since - HELD_ONSET_MS : Math.max(0, now() - HELD_ONSET_MS));
    options.trace(event, { reason, probability: detectorProbability, levelDbfs: detectorLevelDbfs,
      ...traceEvidence(evidence) });
  };

  const freeze = () => {
    matcher.pause();
    canceller?.pause();
  };
  const unfreeze = () => {
    matcher.resume();
    canceller?.resume();
  };
  const release = (reason = "closed") => {
    if (!hold) return;
    traceDecision("hold_release", reason);
    clearTimeout(holdTimer);
    hold = null;
    emptyHolds += 1;
    unfreeze();
    options.playout?.release();
  };
  /** The hold ran out. */
  const expire = (reason = "timer") => {
    holdSpent = now();
    release(reason);
  };
  const expireIn = (ms: number) => {
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => expire("timer"), ms);
    holdTimer.unref?.();
  };
  const begin = (reason = "detector") => {
    if (!options.playout?.hold()) return;
    const at = now();
    hold = { since: at, heardAt: at, voice: false, stop: false };
    traceDecision("hold_start", reason);
    freeze();
    expireIn(MAX_HOLD_MS);
  };
  /** The longest the hold going on may last, as things stand at `at`. */
  const limit = ({ voice, stop, heardAt }: { voice: boolean; stop: boolean; heardAt: number }, at: number) => {
    if (stop) return MAX_STOP_HOLD_MS;
    const goesOn = at - heardAt < RELEASE_AFTER_MS;
    return !voice || (options.wordsHeard && goesOn) ? MAX_HOLD_MS : MAX_VOICE_HOLD_MS;
  };
  const holdOnSpeech = (probability: number) => {
    const at = now();
    if (probability >= HOLD_PROBABILITY) {
      if (holdSpent !== null) holdSpent = at;
      else if (hold) hold.heardAt = at;
      else if (emptyHolds < MAX_EMPTY_HOLDS) begin();
    } else if (holdSpent !== null && at - holdSpent >= RELEASE_AFTER_MS) holdSpent = null;
    if (!hold) return;
    if (!hold.voice && matcher.evidence(hold.since - HELD_ONSET_MS).unexplainedMs >= HELD_VOICE_MS) {
      hold.voice = true;
      // The longest a voice is held: the windows end it sooner where it goes on.
      expireIn(MAX_VOICE_HOLD_MS - (at - hold.since));
    }
    if (at - hold.since >= limit(hold, at)) expire("hold_limit");
    else if (!hold.voice && at - hold.heardAt >= RELEASE_AFTER_MS) release("detector_quiet");
  };

  /** The oldest `length` raw samples, as far as there are that many. */
  const takeRaw = (length: number): Int16Array => {
    const out = new Int16Array(Math.min(length, rawLength));
    for (let at = 0; at < out.length; ) {
      const head = raw[0]!;
      const part = head.subarray(0, out.length - at);
      out.set(part, at);
      at += part.length;
      if (part.length === head.length) raw.shift();
      else raw[0] = head.subarray(part.length);
    }
    rawLength -= out.length;
    return out;
  };

  const listen = (stream: VADStream, event: VADEvent): VADEvent => {
    if (options.onPhone()) return event;
    const microphone = streams[0] === stream;
    if (event.type === VADEventType.START_OF_SPEECH) {
      if (microphone) speechSince = now() - event.speechDuration - ONSET_MS;
    } else if (event.type === VADEventType.END_OF_SPEECH) {
      if (microphone) speechSince = null;
    } else {
      if (microphone) {
        let came = 0;
        let kept = 0;
        let samples = 0;
        for (const frame of event.frames) {
          const data = canceller ? takeRaw(frame.data.length) : frame.data;
          matcher.heard(data, frame.sampleRate, frame.channels, event.probability);
          came += energy(data);
          kept += energy(frame.data);
          samples += frame.data.length;
        }
        if (options.trace) {
          detectorProbability = event.probability;
          detectorLevelDbfs = samples && came ? 10 * Math.log10(came / samples / 32768 ** 2) : null;
        }
        holdOnSpeech(kept > HOLD_SHARE * came ? event.probability : 0);
      }
      if (speechSince !== null && event.speechDuration >= CHECK_FROM_MS) {
        const evidence = matcher.evidence(speechSince);
        if (options.trace && (evidence.verdict === "echo" || event.speechDuration >= VAD_INTERRUPTION_MS)) options.trace("detector_decision", {
          probability: detectorProbability, levelDbfs: detectorLevelDbfs, durationMs: event.speechDuration,
          ...traceEvidence(evidence),
        });
        if (evidence.verdict === "echo") return { ...event, speechDuration: 0 };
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
        if (at === 0) {
          speechSince = null;
          release("stream_closed");
          takeRaw(rawLength);
        }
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
      if (replyEnded) emptyHolds = 0;
      replyEnded = false;
      if (!options.onPhone()) {
        matcher.played(frame.data, frame.sampleRate, frame.channels);
        canceller?.played(frame.data, frame.sampleRate, frame.channels);
      }
      await this.next.captureFrame(frame);
    }
    override flush(): void {
      super.flush();
      replyEnded = true;
      this.next.flush();
    }
    clearBuffer(): void {
      matcher.cut();
      canceller?.cut();
      // A held reply that is cut stays where it was held.
      if (hold) {
        traceDecision("hold_release", "playout_cut");
        clearTimeout(holdTimer);
        hold = null;
        unfreeze();
      }
      replyEnded = true;
      this.next.clearBuffer();
    }
    override pause(): void {
      // A pause holds the reply back, not what `played` was given: that goes on being heard.
      if (now() >= besideUntil) freeze();
      super.pause();
    }
    override resume(): void {
      unfreeze();
      super.resume();
    }
  }

  return {
    microphone(frame) {
      // A phone line cancels its own echo.
      if (options.onPhone()) return frame;
      canceller ??= new EchoCanceller(now);
      raw.push(frame.data.slice());
      rawLength += frame.data.length;
      if (rawLength > MAX_RAW) takeRaw(rawLength - MAX_RAW);
      return new AudioFrame(canceller.process(frame.data), frame.sampleRate, frame.channels, frame.samplesPerChannel);
    },
    heardWords(words) {
      if (options.onPhone()) return;
      if (words === "other") {
        if (!hold) return;
        // Not again for the same sound.
        holdSpent = now();
        release("other_words");
        return;
      }
      // Also a reply no sound has held, or one held twice for nothing: these words are not nothing.
      if (!hold) begin("stop_words");
      if (!hold) return;
      hold.voice = hold.stop = true;
      expireIn(MAX_STOP_HOLD_MS - (now() - hold.since));
    },
    vad: (vad) => new GuardedVad(vad),
    output: (output) => new GuardedOutput(output),
    played(frame) {
      if (options.onPhone()) return;
      besideUntil = Math.max(besideUntil, now()) + (frame.samplesPerChannel / frame.sampleRate) * 1000;
      matcher.played(frame.data, frame.sampleRate, frame.channels);
      canceller?.played(frame.data, frame.sampleRate, frame.channels);
    },
    cutPlayed() {
      besideUntil = 0;
      matcher.cut();
      canceller?.cut();
    },
    transcript(event) {
      const final = event.type === stt.SpeechEventType.FINAL_TRANSCRIPT;
      const interim = event.type === stt.SpeechEventType.INTERIM_TRANSCRIPT || event.type === stt.SpeechEventType.PREFLIGHT_TRANSCRIPT;
      if (final || interim) options.trace?.("transcript_arrival", { kind: final ? "final" : "interim" });
      const text = event.alternatives?.[0]?.text?.trim();
      if ((!final && !interim) || !text || options.onPhone()) return [event];

      if (interim) {
        const evidence = matcher.evidence(undecidedSince);
        options.trace?.("transcript_decision", { kind: "interim", ...traceEvidence(evidence) });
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
      const distorted = evidence.verdict === "caller" && text.split(/\s+/u).filter((word) => /[\p{L}\p{N}]/u.test(word)).length >= 2;
      if (distorted) {
        evidence = matcher.evidence(undecidedSince, end, true);
      }
      let { verdict } = evidence;
      let reusedPriorVerdict = false;
      if (verdict !== "silence") lastFinal = { at: now(), verdict };
      else if (lastFinal !== null && now() - lastFinal.at < SAME_SPEECH_MS && matcher.audibleMs(undecidedSince) <= QUIET_SPEECH_MS) {
        verdict = lastFinal.verdict;
        reusedPriorVerdict = true;
      }
      undecidedSince = boundary ?? (late ? speaking : (speechSince ?? now()));
      finalMidSpeech = boundary === undefined && !late && speechSince !== null;
      const shown = interimShown;
      interimShown = false;
      options.trace?.("transcript_decision", { kind: "final", ...traceEvidence(evidence), verdict, matchedVerdict: evidence.verdict, reusedPriorVerdict, distorted });
      if (verdict !== "echo") return [event];
      logInfo("voice", `the agent's own voice came back (${evidence.echoMs} ms of it, ${evidence.lagsMs.join("/")} ms after it played): not a caller turn`);
      // LiveKit and the page keep the last interim until something replaces it.
      if (!shown) return [];
      return [{ ...event, type: stt.SpeechEventType.INTERIM_TRANSCRIPT, alternatives: [{ ...event.alternatives![0], text: "" }] }];
    },
    close() {
      release();
      for (const close of closers.splice(0)) close();
    },
  };
}
