/**
 * Kugel TTS as a first-class LiveKit agents TTS plugin. Wraps the existing
 * {@link KugelTtsSession} (one shared `/ws/tts/multi` socket, one context per
 * reply segment) behind the `tts.TTS` / `tts.SynthesizeStream` contract.
 *
 * Word timestamps from the ingress's forced alignment are forwarded as
 * LiveKit `timedTranscripts`, which powers the framework's synchronized
 * transcripts: an interrupted reply's chat-context entry is truncated to the
 * words that actually PLAYED — with exact alignment, not estimates.
 */

import {
  type APIConnectOptions,
  APIError,
  AudioByteStream,
  shortuuid,
  tts,
} from "@livekit/agents";
import { createTimedString, type TimedString } from "@livekit/agents";
import type { AudioFrame } from "@livekit/rtc-node";
import type { EarlySpeech } from "../../../llm/early-step.js";
import { logError, logInfo } from "../../log.js";
import {
  KugelTtsSession,
  type KugelTtsConfig,
  type TtsWordTimestamp,
} from "../kugel-tts.js";
import { PreparedLine, type TurnReceiver } from "./prepared-line.js";

export class KugelTTS extends tts.TTS {
  label = "kugelaudio.TTS";
  readonly session: KugelTtsSession;
  private readonly streams = new Map<number, TurnReceiver>();
  /** The line made ahead, until the first reply takes it over or says something else. */
  private prepared: PreparedLine | null = null;
  /** The speech of an early answer no turn has taken: no reply sees it. */
  private unclaimed: PreparedLine | null = null;
  private turnCounter = 0;
  private closing = false;

  constructor(config: KugelTtsConfig) {
    // `alignedTranscript` is the flag that makes the timed transcripts below
    // MEAN anything. LiveKit gates the aligned-transcript path on
    // `tts.capabilities.alignedTranscript && session.useTtsAlignedTranscript`
    // (agent_activity.ts); the session half defaults to true, so without this
    // half every TimedString we emit was computed, forwarded and dropped, and
    // the interrupted-reply cut fell back to estimating from audio duration.
    // That estimate is what put the split in the wrong place on screen.
    super(config.sampleRate, 1, { streaming: true, alignedTranscript: true });
    this.session = new KugelTtsSession(config, {
      onAudio: (b64, turnId) => this.streams.get(turnId)?.handleAudio(b64),
      onDone: (turnId) => this.streams.get(turnId)?.handleDone(),
      onWordTimestamps: (turnId, words) => this.streams.get(turnId)?.handleWords(words),
      onError: (message, turnId) => this.streams.get(turnId)?.handleError(message),
    });
    // Prewarm the socket so the first reply skips the WS handshake.
    void this.session.connect().catch(() => {
      // KEEP-JUSTIFIED: prewarm is best-effort; the first turn reconnects and
      // surfaces a hard failure through the stream's error path.
    });
  }

  stream(options?: { connOptions?: APIConnectOptions }): KugelSynthesizeStream {
    return this.createStream(true, options?.connOptions);
  }

  /**
   * Make the audio of `text` now, for the reply that will say it. The first reply to speak plays
   * it when it says exactly this line; any other first reply drops it and is synthesized as usual.
   */
  prepare(text: string): void {
    if (this.closing || this.prepared || !text.trim()) return;
    const line = this.createLine(text, "opening line");
    this.prepared = line;
    logInfo("voice", `tts opening line asked ahead @${Math.round(performance.now())}`);
    this.send(line.turnId, this.session.streamInput(line.turnId, text).then(() => this.session.endInput(line.turnId)));
  }

  /**
   * Make the speech of an early answer as its words come (`turnTaking.earlySpeech`). No reply sees
   * it until it is claimed; then the next reply plays it when it starts with those words, and
   * goes on in the same context. Nothing is asked of the service until the first words.
   * `onDiscard` hears of speech that was asked for and thrown away, once.
   */
  prepareEarly(onDiscard?: (chars: number) => void): EarlySpeech {
    let line: PreparedLine | null = null;
    return {
      say: (delta) => {
        if (!line) {
          // The opening line comes first: it is what the first reply says.
          if (this.closing || (this.prepared && !this.prepared.mayGoOn)) return;
          this.discardLine(this.unclaimed);
          this.discardLine(this.prepared);
          line = this.createLine("", "early speech", true, onDiscard);
          this.unclaimed = line;
          logInfo("voice", `tts early speech asked ahead @${Math.round(performance.now())}`);
        } else if (this.unclaimed !== line) return;
        line.add(delta);
        this.send(line.turnId, this.session.streamInput(line.turnId, delta));
      },
      end: () => {
        if (line && this.unclaimed === line) this.send(line.turnId, this.session.flushInput(line.turnId));
      },
      claim: () => {
        if (!line || this.unclaimed !== line) return;
        this.unclaimed = null;
        this.prepared = line;
      },
      discard: () => this.discardLine(line),
    };
  }

  private createLine(text: string, what: string, mayGoOn = false, onDiscard?: (chars: number) => void): PreparedLine {
    const turnId = ++this.turnCounter;
    const line: PreparedLine = new PreparedLine(
      text,
      turnId,
      (message) => {
        this.forget(line);
        this.releaseStream(turnId);
        line.onDiscard?.(line.text.length);
        logError("voice", `${what} not made ahead, it is synthesized when it is said: ${message}`);
        // One that may go on was never closed: end its context.
        if (mayGoOn) this.send(turnId, this.session.flush(turnId));
      },
      mayGoOn,
      onDiscard,
    );
    this.streams.set(turnId, line);
    return line;
  }

  /** Report a failed send to whoever holds the turn by now: the line, or the reply that took it over. */
  private send(turnId: number, sent: Promise<void>): void {
    void sent.catch((error: unknown) => this.streams.get(turnId)?.handleError(error instanceof Error ? error.message : String(error)));
  }

  private forget(line: PreparedLine): void {
    if (this.prepared === line) this.prepared = null;
    if (this.unclaimed === line) this.unclaimed = null;
  }

  private discardLine(line: PreparedLine | null): void {
    if (line && (this.prepared === line || this.unclaimed === line)) this.dropPrepared(line);
  }

  /** The line made ahead, while no reply has spoken. */
  get preparedLine(): PreparedLine | null {
    return this.prepared;
  }

  /** `stream` says the prepared line: it receives that turn from here on. */
  takePrepared(line: PreparedLine, stream: KugelSynthesizeStream): void {
    this.forget(line);
    this.streams.set(line.turnId, stream);
    line.replayTo(stream);
  }

  /** The reply says something else, or the line is of no use any more. */
  dropPrepared(line: PreparedLine): void {
    this.forget(line);
    this.releaseStream(line.turnId);
    line.onDiscard?.(line.text.length);
    void this.session.flush(line.turnId).catch(() => {
      // KEEP-JUSTIFIED: cancelling audio nobody will hear; the reply reports its own failures.
    });
  }

  private createStream(reportErrors: boolean, connOptions?: APIConnectOptions): KugelSynthesizeStream {
    const turnId = ++this.turnCounter;
    const stream = new KugelSynthesizeStream(this, turnId, reportErrors, connOptions);
    this.streams.set(turnId, stream);
    return stream;
  }

  /** One-shot synthesis: drive a streaming segment with the full text. */
  synthesize(text: string, connOptions?: APIConnectOptions): tts.ChunkedStream {
    // LiveKit starts the one-shot task after this method returns. It can run
    // after close() has already cancelled all registered streams.
    return new KugelChunkedStream(
      this,
      text,
      () => this.closing ? undefined : this.createStream(false),
      connOptions,
    );
  }

  /** Report playback failures to the caller of this stream, outside the session error budget. */
  synthesizeForPlayback(text: string): KugelSynthesizeStream {
    const stream = this.createStream(false);
    stream.pushText(text);
    stream.endInput();
    return stream;
  }

  releaseStream(turnId: number): void {
    this.streams.delete(turnId);
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const stream of this.streams.values()) stream.close();
    await this.session.close();
    await super.close();
  }
}

export class KugelSynthesizeStream extends tts.SynthesizeStream implements TurnReceiver {
  label = "kugelaudio.SynthesizeStream";
  private readonly kugel: KugelTTS;
  /** Changes once, when the reply takes over the line made ahead. */
  private turnId: number;
  private readonly bstream: AudioByteStream;
  private readonly requestId = shortuuid();
  private readonly segmentId = shortuuid();
  private pendingWords: TimedString[] = [];
  /** Alignment words received for this reply. Reported once per reply because
   * "are word timestamps actually arriving" was diagnosed three times from the
   * absence of evidence rather than its presence — a silent path looks
   * identical to a working one. */
  private wordsSeen = 0;
  /** Overlap accounting for one reply, so "do we stream into TTS or wait for
   * the whole reply" is answered by measurement instead of by reading the
   * pipeline. `inputDoneAt` after `firstAudioAt` means the ingress was still
   * being fed while audio was already playing — i.e. genuinely overlapped. */
  private firstTextAt: number | null = null;
  private firstAudioAt: number | null = null;
  private inputDoneAt: number | null = null;
  private chunksIn = 0;
  /** The newest decoded frame, held until the next one shows it is not the reply's last:
   * the last frame is flagged `final` in handleDone (cartesia's lastFrame pattern). Held per
   * frame, not per Kugel audio chunk: holding the whole chunk delayed the reply's first audio
   * by one chunk interval (~100 ms measured), since chunk 1 waited for chunk 2 to arrive. */
  private lastFrame: AudioFrame | null = null;
  private done = false;
  private failure?: APIError;
  private resolveDone!: () => void;
  private readonly doneFut = new Promise<void>((resolve) => {
    this.resolveDone = resolve;
  });

  constructor(
    kugel: KugelTTS,
    turnId: number,
    private readonly reportErrors: boolean,
    connOptions?: APIConnectOptions,
  ) {
    super(kugel, connOptions);
    this.kugel = kugel;
    this.turnId = turnId;
    // 20 ms frames, not AudioByteStream's 100 ms default: Kugel sends ~70 ms audio chunks, so
    // with 100 ms frames the reply's first frame could only form once the second chunk arrived.
    this.bstream = new AudioByteStream(kugel.sampleRate, kugel.numChannels, kugel.sampleRate / 50);
    this.abortSignal.addEventListener("abort", () => this.resolveDone(), { once: true });
  }

  handleAudio(b64: string): void {
    if (this.closed) return;
    this.firstAudioAt ??= performance.now();
    const bytes = Buffer.from(b64, "base64");
    const frames = this.bstream.write(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
    for (const frame of frames) this.hold(frame);
  }

  handleWords(words: TtsWordTimestamp[]): void {
    if (this.closed) return;
    this.wordsSeen += words.length;
    this.pendingWords.push(
      ...words.map((word) =>
        createTimedString({ text: `${word.word} `, startTime: word.startSec, endTime: word.endSec }),
      ),
    );
  }

  handleDone(): void {
    if (this.done) return;
    this.done = true;
    if (this.firstTextAt !== null) {
      const since = (at: number | null) => (at === null ? "n/a" : `${Math.round(at - this.firstTextAt!)}ms`);
      const overlapped =
        this.firstAudioAt !== null && this.inputDoneAt !== null && this.inputDoneAt > this.firstAudioAt;
      logInfo(
        "voice",
        `tts stream reply ${this.turnId}: ${this.chunksIn} chunk(s) in, firstText @${Math.round(this.firstTextAt!)}, first audio +${since(this.firstAudioAt)}, input done +${since(this.inputDoneAt)} — ${overlapped ? "OVERLAPPED (still feeding while speaking)" : "serial (all text in before first audio)"}`,
      );
    }
    logInfo(
      "voice",
      this.wordsSeen > 0
        ? `tts alignment: ${this.wordsSeen} word timestamp(s) for reply ${this.turnId}`
        : `tts alignment: NONE for reply ${this.turnId} — the ingress returned no word_timestamps, so an interrupted reply cannot be cut at the word the caller heard`,
    );
    for (const frame of this.bstream.flush()) this.hold(frame);
    if (this.lastFrame !== null) this.put(this.lastFrame, true);
    this.lastFrame = null;
    if (!this.queue.closed) this.queue.put(tts.SynthesizeStream.END_OF_STREAM);
    this.resolveDone();
  }

  override get error(): APIError | undefined {
    return this.failure;
  }

  handleError(message: string): void {
    if (this.done || this.closed) return;
    this.done = true;
    // LiveKit cannot replay a streaming input queue that has already been consumed.
    this.failure = new APIError(message, { retryable: false });
    if (!this.input.closed) this.input.close();
    this.resolveDone();
    logError("voice", `Kugel TTS stream error: ${message}`);
  }

  /** Emit the held frame, now known not to be the last, and hold `frame`. */
  private hold(frame: AudioFrame): void {
    if (this.lastFrame !== null) this.put(this.lastFrame, false);
    this.lastFrame = frame;
  }

  private put(frame: AudioFrame, final: boolean): void {
    if (this.queue.closed) return;
    this.queue.put({
      requestId: this.requestId,
      segmentId: this.segmentId,
      frame,
      final,
      timedTranscripts: this.pendingWords.length > 0 ? this.pendingWords : undefined,
    });
    this.pendingWords = [];
  }

  /** Play the line made ahead as this reply. */
  private takeOver(line: PreparedLine): void {
    this.kugel.releaseStream(this.turnId);
    this.turnId = line.turnId;
    logInfo("voice", `tts ${line.mayGoOn ? "early speech" : "opening line"} taken over @${Math.round(performance.now())}`);
    this.kugel.takePrepared(line, this);
  }

  protected async run(): Promise<void> {
    // What the reply has said while it can still be the line made ahead.
    let held = "";
    let line: PreparedLine | null | undefined;
    try {
      let sawText = false;
      // The line taken over ended in a space, which the reply says again with its next words.
      let spaceSent = false;
      // Only a reply of the call (it reports its errors), not an announcement beside it. Looked
      // up at the first words: the turn claims an early answer's speech just before it says them.
      line = this.reportErrors ? undefined : null;
      for await (const data of this.input) {
        if (this.failure || this.closed) break;
        if (data === tts.SynthesizeStream.FLUSH_SENTINEL) continue;
        if (!data) continue;
        sawText = true;
        this.chunksIn += 1;
        this.firstTextAt ??= performance.now();
        this.markStarted();
        if (line === undefined) line = this.kugel.preparedLine;
        // Another reply may have spoken first, or the line may have failed, since the last chunk.
        if (line && line !== this.kugel.preparedLine) line = null;
        held += data;
        let text = held;
        // LiveKit's text filters keep a reply's trailing space back until more words follow.
        const made = line?.mayGoOn ? line.text.trimEnd() : null;
        if (line && made !== null && held.startsWith(made)) {
          // The reply says all that was made ahead: what follows goes on in its context.
          text = held.slice(made.length);
          spaceSent = made !== line.text;
          this.takeOver(line);
        } else if (line) {
          if (line.mayBecome(held)) continue;
          this.kugel.dropPrepared(line);
        }
        line = null;
        held = "";
        if (spaceSent) {
          text = text.trimStart();
          spaceSent = !text;
        }
        await this.kugel.session.streamInput(this.turnId, text);
      }
      this.inputDoneAt = performance.now();
      if (!this.failure && !this.closed) {
        if (sawText) {
          if (line && line === this.kugel.preparedLine && line.is(held)) {
            this.takeOver(line);
          } else {
            if (line && line === this.kugel.preparedLine) this.kugel.dropPrepared(line);
            if (held) await this.kugel.session.streamInput(this.turnId, held);
          }
          // Nothing to do for the opening line, which was made whole.
          await this.kugel.session.endInput(this.turnId);
          await this.doneFut; // audio keeps arriving until context_closed
        } else {
          this.handleDone();
        }
      }
    } catch (error) {
      this.handleError(error instanceof Error ? error.message : String(error));
    } finally {
      // Speech made ahead is for this reply alone; the opening line waits for the next one.
      if (line?.mayGoOn && line === this.kugel.preparedLine) this.kugel.dropPrepared(line);
      if (!this.done || this.failure) {
        // Cancel only this turn so another stream can keep playing.
        this.done = true;
        void this.kugel.session.flush(this.turnId).catch(() => {
          // KEEP-JUSTIFIED: cancellation cleanup after the reply was already
          // abandoned; there is no consumer left to surface this to.
        });
        this.resolveDone();
      }
      this.kugel.releaseStream(this.turnId);
    }
    if (this.failure && this.reportErrors) throw this.failure;
  }
}

/** One-shot wrapper: pipe the full text through a streaming segment. */
class KugelChunkedStream extends tts.ChunkedStream {
  label = "kugelaudio.ChunkedStream";

  constructor(
    kugel: KugelTTS,
    text: string,
    private readonly createStream: () => KugelSynthesizeStream | undefined,
    connOptions?: APIConnectOptions,
  ) {
    super(text, kugel, connOptions);
  }

  protected async run(): Promise<void> {
    if (this.abortSignal.aborted) return;
    const stream = this.createStream();
    if (!stream) return;
    const closeStream = () => stream.close();
    this.abortSignal.addEventListener("abort", closeStream, { once: true });
    try {
      stream.pushText(this.inputText);
      stream.endInput();
      for await (const audio of stream) {
        if (audio === tts.SynthesizeStream.END_OF_STREAM) break;
        if (!this.queue.closed) this.queue.put(audio);
      }
      if (stream.error) throw stream.error;
    } finally {
      this.abortSignal.removeEventListener("abort", closeStream);
    }
  }
}
