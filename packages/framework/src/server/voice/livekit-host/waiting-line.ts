/**
 * A short line while a spoken reply takes long (`<Agent waitingLine>`), so the caller does not sit
 * in silence.
 *
 * The line is audio beside the reply, not a reply: no model request, no speech in LiveKit's queue
 * (`say` would play only after the reply being generated, and Curb's model and tool loop runs
 * inside that generation), nothing in the transcript the model reads, and nothing the session's
 * latency figures count.
 *
 * One clock measures the silence: from the caller's last word, or from the end of the last audio
 * they were sent, while a turn of theirs still owes them a reply: until the model ends it with
 * nothing to say, or the session ends the reply's audio (`flush`). A line that is playing is heard
 * to its end, and the reply waits for it; the caller's voice stops it.
 */

import type { AudioFrame } from "@livekit/rtc-node";
import { VADEventType, voice, type VAD } from "@livekit/agents";
import type { AgentTurnStreamEvent } from "../../../llm/types.js";
import { END_CALL_TOOL_NAME, SKIP_TURN_TOOL_NAME } from "../../../types.js";
import type { WaitingLineTimes } from "../../../waiting-line-settings.js";
import type { WaitingWording } from "./waiting-lines.js";

/** Audio being sent to the caller beside the session's own. */
export type Aside = {
  /** Resolves once it has played, or was cut. */
  done: Promise<unknown>;
  cut(): void;
};

/** A turn that starts longer than this after the last speech heard was not started by it. */
const STALE_SPEECH_MS = 5000;
/** The detector states speech this long after it began, on top of the duration it states, with
 * room to spare: a sound not heard as the caller by then is none. */
const HEARD_LATE_MS = 200;
/** How often a line that may not play yet is looked at again. */
const RETRY_MS = 250;
/** A playout that is never reported must not hold the reply back. */
const PLAYOUT_SLACK_MS = 1000;

export type WaitingLineEvent =
  | { name: "voice_waiting_line"; data: { line: number; kind: "waiting" | "apology"; sinceCallerMs: number } }
  | { name: "voice_waiting_ended"; data: { lines: number; sinceCallerMs: number } };

export type WaitingLineOptions = {
  times: WaitingLineTimes;
  /** The lines in the call's language, or null when it has none. */
  wording: () => WaitingWording | null;
  /** What speaks now: audio made with another voice is not reused. */
  voice: () => object;
  /** `text` in that voice. */
  synthesize: (text: string) => Promise<AudioFrame[]>;
  play: (frames: AudioFrame[]) => Aside | null;
  /** How long speech goes on before it is the caller's and stops a reply (`callerHeard`). */
  heardAfterMs: () => number;
  /** Whether no line may play now: a transfer, a caller who left. */
  blocked: () => boolean;
  report: (event: WaitingLineEvent) => void;
  log: (message: string) => void;
  now?: () => number;
};

export type WaitingLine = {
  /** `turn`, the events of one turn the caller's speech started, watched for what it still owes. */
  watch(turn: AsyncIterable<AgentTurnStreamEvent>, signal: AbortSignal): AsyncGenerator<AgentTurnStreamEvent>;
  /** There is sound that may be the caller: no line starts for a moment, one playing goes on. */
  callerSpeaking(): void;
  /** That sound has gone on long enough to be the caller: the line stops. */
  callerHeard(): void;
  /** Speech-to-text has words. They stop a line that was playing when they began. */
  callerWords(): void;
  /** The caller's last word was at `atMs`, on the wall clock. */
  callerStopped(atMs: number): void;
  /** The session's audio output, so that the reply is seen and waits for a line playing. */
  output(next: voice.AudioOutput): voice.AudioOutput;
  /** No line for what is pending now, and the one playing stops. */
  hush(): void;
  stop(): void;
};

type Turn = {
  /** What the silence is measured from, before anything was sent. */
  anchor: number;
  /** The model has no more to say in this turn. */
  done: boolean;
  /** It said something, so audio is to be waited for. */
  hasText: boolean;
  said: number;
  /** The reply's audio after a line was reported. */
  answered: boolean;
};

export function createWaitingLine(options: WaitingLineOptions): WaitingLine {
  const now = options.now ?? (() => Date.now());
  const { afterMs, againAfterMs } = options.times;
  let turn: Turn | null = null;
  let speaking = false;
  /** When the sound going on, or the last one, began. */
  let soundAt = -Infinity;
  /** It is the caller, and not a cough, a noise or the line's own echo. */
  let heard = false;
  let stopped = false;
  let lastSpeechAt: number | null = null;
  /** When the audio sent so far will have played. */
  let playsUntil = 0;
  let playing: (Aside & { startedAt: number; finished: Promise<void> }) | null = null;
  let lastText: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Raised to drop a line still being synthesized. */
  let epoch = 0;
  const synthesized = new WeakMap<object, Map<string, Promise<AudioFrame[]>>>();

  const frames = (text: string) => {
    const voiceNow = options.voice();
    const ofVoice = synthesized.get(voiceNow) ?? new Map<string, Promise<AudioFrame[]>>();
    synthesized.set(voiceNow, ofVoice);
    let found = ofVoice.get(text);
    if (!found) {
      found = options.synthesize(text);
      ofVoice.set(text, found);
      // A failed line is tried again next time; whoever awaits it gets the failure.
      void found.catch(() => ofVoice.delete(text));
    }
    return found;
  };

  const failed = (what: string) => (error: unknown) =>
    options.log(`${what}: ${error instanceof Error ? error.message : String(error)}`);

  /** The turn's next line, made ahead of its time so that it starts when it is due. */
  const prepare = (current: Turn) => {
    const wording = options.wording();
    if (wording) void frames(lineFor(current, wording)).catch(failed("waiting line not synthesized"));
  };

  const due = (current: Turn) => {
    if (playsUntil > current.anchor) return playsUntil + againAfterMs;
    return current.anchor + (current.said > 0 ? againAfterMs : afterMs);
  };

  const callerMayBeSpeaking = () => speaking && (heard || now() - soundAt < options.heardAfterMs() + HEARD_LATE_MS);

  const unschedule = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  const schedule = (atLeastMs = 0) => {
    unschedule();
    if (stopped || (speaking && heard) || !turn || turn.said > 2) return;
    timer = setTimeout(() => void fire(), Math.max(atLeastMs, due(turn) - now()));
  };

  const cut = () => {
    epoch += 1;
    if (!playing) return;
    // `playing` stays until `finished`: a line cut is still handing over its last frame for a
    // moment, and the reply waits for that.
    playing.cut();
    playsUntil = now();
  };

  /** Nothing more is owed: no further line. One playing is heard to its end. */
  const release = () => {
    turn = null;
    unschedule();
    epoch += 1;
  };

  /** `release`, and the line playing stops. */
  const drop = (which: Turn | null = turn) => {
    if (which === null || which !== turn) return;
    release();
    cut();
  };

  /** The next line: the two waiting lines in turns, never the last one said, then the apology. */
  const lineFor = (current: Turn, wording: WaitingWording) => {
    if (current.said === 2) return wording.apology;
    const [first, second] = wording.waiting;
    return lastText === first ? second : first;
  };

  const fire = async (): Promise<void> => {
    timer = undefined;
    const current = turn;
    if (!current) return;
    if (now() < due(current)) return schedule();
    if (playing || options.blocked() || callerMayBeSpeaking()) return schedule(RETRY_MS);
    const wording = options.wording();
    if (!wording) return;
    const text = lineFor(current, wording);
    const at = epoch;
    let audio: AudioFrame[];
    try {
      audio = await frames(text);
    } catch (error) {
      // KEEP-JUSTIFIED: a line that cannot be spoken leaves the silence there was without it; the
      // reply goes on, and the cause is in the log.
      failed("waiting line not synthesized")(error);
      return;
    }
    // The answer came, the caller spoke or the turn ended while it was being made.
    if (at !== epoch || turn !== current || callerMayBeSpeaking()) return schedule(RETRY_MS);
    // Also a line another look at the same turn has started meanwhile.
    if (playing || now() < due(current) || options.blocked()) return schedule(RETRY_MS);

    const length = audio.reduce((ms, frame) => ms + (frame.samplesPerChannel / frame.sampleRate) * 1000, 0);
    const startedAt = now();
    const aside = options.play(audio);
    // The room cannot play it now: it is not said, and not counted.
    if (!aside) return schedule(RETRY_MS);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finished = Promise.race([
      aside.done.then(() => undefined, failed("waiting line not played")),
      new Promise<void>((resolve) => (timeout = setTimeout(resolve, length + PLAYOUT_SLACK_MS))),
    ]).finally(() => {
      clearTimeout(timeout);
      if (playing?.finished === finished) playing = null;
    });
    playing = { ...aside, startedAt, finished };
    playsUntil = startedAt + length;
    lastText = text;
    current.said += 1;
    if (current.said <= 2) prepare(current);
    options.report({
      name: "voice_waiting_line",
      data: {
        line: current.said,
        kind: text === wording.apology ? "apology" : "waiting",
        sinceCallerMs: Math.round(startedAt - current.anchor),
      },
    });
    schedule();
  };

  /** A frame of the reply is about to be sent: a line not yet playing is no longer needed. One
   * playing is heard to its end. */
  const replyArrived = () => {
    epoch += 1;
  };

  /** A frame of the reply is going out. */
  const replySent = (lengthMs: number) => {
    const startsAt = Math.max(playsUntil, now());
    playsUntil = startsAt + lengthMs;
    if (!turn) return;
    if (turn.said > 0 && !turn.answered) {
      turn.answered = true;
      options.report({ name: "voice_waiting_ended", data: { lines: turn.said, sinceCallerMs: Math.round(startsAt - turn.anchor) } });
    }
  };

  /** How often the reply was cut. */
  let clears = 0;

  class WaitingOutput extends voice.AudioOutput {
    constructor(private readonly next: voice.AudioOutput) {
      super(next.sampleRate, next, { pause: true });
    }
    override async captureFrame(frame: AudioFrame): Promise<void> {
      replyArrived();
      if (playing) {
        const before = clears;
        await playing.finished;
        // The reply was cut while it waited: what was held of it is not sent.
        if (clears !== before) return;
      }
      replySent((frame.samplesPerChannel / frame.sampleRate) * 1000);
      await super.captureFrame(frame);
      await this.next.captureFrame(frame);
    }
    override flush(): void {
      // All of the reply's audio has been sent, or there was none to send.
      if (turn?.done) release();
      super.flush();
      this.next.flush();
    }
    clearBuffer(): void {
      clears += 1;
      // A reply cut once its turn had no more to say: there is nothing left to wait for.
      if (turn?.done) drop();
      else cut();
      playsUntil = Math.min(playsUntil, now());
      this.next.clearBuffer();
    }
  }

  return {
    async *watch(events, signal) {
      drop();
      const at = now();
      const current: Turn = {
        anchor: lastSpeechAt !== null && at - lastSpeechAt < STALE_SPEECH_MS ? lastSpeechAt : at,
        done: false,
        hasText: false,
        said: 0,
        answered: false,
      };
      const aborted = () => drop(current);
      if (!signal.aborted && !stopped) {
        turn = current;
        signal.addEventListener("abort", aborted);
        prepare(current);
        schedule();
      }
      let completed = false;
      try {
        for await (const event of events) {
          if (event.type === "delta" && event.delta.trim()) current.hasText = true;
          // The model chose silence, or is saying goodbye.
          if (event.type === "tool" && event.ok && (event.toolCall.name === SKIP_TURN_TOOL_NAME || event.toolCall.name === END_CALL_TOOL_NAME)) {
            drop(current);
          }
          yield event;
        }
        completed = true;
      } finally {
        current.done = true;
        // A reply still being synthesized is waited for, until its audio ends. A turn with nothing
        // to say is over now, and a line playing then is heard to its end.
        if (turn === current && !(completed && current.hasText)) release();
        // A turn still waiting for its audio is let go if its reply is cut.
        if (turn !== current) signal.removeEventListener("abort", aborted);
      }
    },
    callerSpeaking() {
      speaking = true;
      heard = false;
      soundAt = now();
    },
    callerHeard() {
      if (!speaking) return;
      heard = true;
      unschedule();
      cut();
    },
    callerWords() {
      if (!playing || soundAt < playing.startedAt) return;
      cut();
      schedule();
    },
    callerStopped(atMs) {
      speaking = false;
      lastSpeechAt = atMs;
      if (!turn) return;
      // A word that stopped no turn starts the silence over; a noise does not.
      if (heard) turn.anchor = atMs;
      schedule();
    },
    output: (next) => new WaitingOutput(next),
    hush: () => drop(),
    stop() {
      stopped = true;
      drop();
    },
  };
}

/**
 * `vad`, the session's detector, telling `line` once what it hears has gone on for `minSpeechMs`.
 * Its events are those the echo and noise guards leave, so the agent's own voice counts for none.
 */
export function hearCaller(vad: VAD, line: Pick<WaitingLine, "callerHeard">, minSpeechMs: number): VAD {
  const stream = vad.stream.bind(vad);
  vad.stream = () => {
    const events = stream();
    const next = events.next.bind(events);
    events.next = async () => {
      const result = await next();
      if (!result.done && result.value.type === VADEventType.INFERENCE_DONE && result.value.speechDuration >= minSpeechMs) {
        line.callerHeard();
      }
      return result;
    };
    return events;
  };
  return vad;
}
