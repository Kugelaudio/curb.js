/**
 * Kugel Ear 1 (`kugel-ear-1`) streaming speech-to-text as a LiveKit agents STT plugin, over
 * KugelAudio's `/v1/audio/transcriptions/stream` WebSocket (protocol: the public Speech to
 * Text API reference, "Stream live audio").
 *
 * One socket per stream, kept open across the caller's turns. The base class resamples room
 * audio to 16 kHz; it goes out as base64 PCM16 `audio_chunk` frames of 50 ms. The server
 * ends each turn itself (KugelTurn by default) and sends the turn's fast final, then a
 * revision (any frame with `revises_final`, `alternatives` today): the whole turn decoded
 * again, usually within a second. The REVISION is the turn's text, because the fast final can miss the start
 * of a turn (in testing it held only the second of two German sentences). The
 * fast final stands in when no revision arrives within {@link REVISION_WAIT_MS}. Either way
 * the turn becomes one FINAL_TRANSCRIPT plus END_OF_SPEECH, the events the Azure plugin
 * emits, so LiveKit's turn handling is unchanged; LiveKit cannot end a turn before that
 * final, so KugelTurn decides when the agent answers.
 *
 * Without speech the server closes an empty turn about once a second, and the revision of an
 * empty turn invents words ("Okay.", "Yeah."), so a turn whose fast final is empty is dropped
 * together with its revision.
 *
 * With `sessionEndsTurn` (the agent's `turnTaking: { endOfTurn: "pause" }`) the session's own
 * voice detector ends the turn instead. The
 * plugin declares LiveKit's `manualFlush` capability, LiveKit flushes the stream when its
 * detector hears the caller stop, and the plugin answers that flush with `end_of_speech`. The
 * service then sends the turn's final and revision and closes the socket: `end_of_speech` is
 * the protocol's only way to end a turn from the client, and it ends the stream with it. So
 * the next audio goes to a new socket, opened at once while the old one delivers its turn,
 * and audio that arrives while it opens waits in the stream's input. The service runs in its
 * `vad` mode there: it drops the stretches without speech (the agent's replies) instead of
 * decoding them with the next turn, and still ends a turn after a second of pause should the
 * session never flush.
 *
 * With `speakerLabels` the service also says who spoke (S1, S2, in the order it hears them). A
 * turn's labels settle a few seconds after its text, so they never hold the turn up: the final
 * carries a {@link TurnLabels} that is filled when they arrive. The service counts speakers per
 * socket. After a reconnect it starts at S1 again, for whoever speaks first, so the new socket's
 * labels continue after the highest one the call has used: a person may get a second label, but
 * two people never share one.
 *
 * Failures go through LiveKit's own retry (`stt.SpeechStream.mainTask`): a server-side error
 * frame (code 429 or 5xx, which ingress sends before it closes 1011 or 1013), a server
 * restart (1012/1013), a dropped or stalled connection (no handshake within the connect
 * timeout, no pong within {@link PING_INTERVAL_MS}) and a refusal with 429 or 5xx throw a
 * retryable `APIError`, and LiveKit runs the stream again with backoff; a refused key or
 * permission (401/402/403), a 4xx error frame and a protocol violation are not retried and
 * end the session as an STT error. Either way a deaf call surfaces instead of looking healthy
 * (see azure-stt-plugin.ts for that incident). A final already received when the socket
 * closes (ingress sends it right before a 1012) still becomes the turn.
 */

import { HttpsProxyAgent } from "https-proxy-agent";
import WebSocket from "ws";
import {
  APIConnectionError,
  APIStatusError,
  DEFAULT_API_CONNECT_OPTIONS,
  type APIConnectOptions,
  normalizeLanguage,
  stt,
} from "@livekit/agents";
import type { AudioFrame } from "@livekit/rtc-node";
import { callText, logError, logInfo } from "../../log.js";
import { SPEAKER_LABELS_NEED_SERVICE_TURNS } from "../turn-taking.js";
import { readTurnSpeakers, TurnLabels, turnLabels } from "./speaker-labels.js";
import { finalBoundaryMs } from "./turn-boundary.js";
import { voiceTimingEnabled } from "../../../llm/voice-timing.js";

export const KUGEL_STT_SAMPLE_RATE = 16000;
export const KUGEL_STT_MODEL = "kugel-ear-1";
const STREAM_PATH = "/v1/audio/transcriptions/stream";
/** Audio per `audio_chunk`: small enough not to delay KugelTurn's 200 ms decision. */
const CHUNK_MS = 50;
const CHUNK_BYTES = (KUGEL_STT_SAMPLE_RATE * 2 * CHUNK_MS) / 1000;
/** Closes after which reconnecting helps: transcription failed mid-stream (1011), the server
 * restarts (1012, 1013), or the connection dropped without a close frame (1006). */
const RETRYABLE_CLOSES = new Set([1006, 1011, 1012, 1013]);
/** How long the end of the call waits for the server to send the last turn and close. */
const DRAIN_TIMEOUT_MS = 5000;
/**
 * How long a fast final waits for its revision before it stands as the turn's text.
 *
 * A shorter wait makes a turn faster only by dropping its revision, and the revisions that come
 * late are the ones that change the most: on hosted calls waiting 600 ms, 5 of 15 turns lost
 * theirs, and on those the fast final differed from the revision in 20% of its words (6% on
 * the turns revised in time), a dropped clause or a misheard key word. At 2000 ms about one
 * turn in a hundred loses it. `revisionWaitMs` trades accuracy for speed per agent.
 */
export const REVISION_WAIT_MS = 2000;
/** Liveness: a ping this often, and a socket that has not answered the previous one is dead. */
export const PING_INTERVAL_MS = 10_000;
const SERVICE_TURN_DETECTION = new Set(["kugelturn", "vad"]);
const TURN_END_REASONS = new Set([
  "client_end_of_speech",
  "model_end_of_turn",
  "silence_timeout",
  "max_duration",
]);

export type KugelSttPluginConfig = {
  /** HTTP(S) API base, e.g. https://api.kugelaudio.com. */
  apiBase: string;
  apiKey: string;
  /** Language code(s); several detect among them, expecting the first. Unset: German or English. */
  language?: string[];
  /** How the service ends a caller's turn: its KugelTurn model (default), or after a second
   * of pause ("vad"). */
  turnDetection?: "kugelturn" | "vad";
  turnDetectionLevel?: "responsive" | "conservative";
  /** The session's own voice detector ends the turn, not the service (see the header): the
   * agent's `turnTaking: { endOfTurn: "pause" }`. Excludes `turnDetection` and its level. */
  sessionEndsTurn?: boolean;
  boostedPhrases?: string[];
  dictionaryIds?: number[];
  projectId?: number;
  /** HTTP CONNECT proxy supplied by the hosted runner's egress policy. */
  proxyUrl?: string;
  /** Say who spoke in each turn (see the header). Excludes `sessionEndsTurn`. */
  speakerLabels?: boolean;
  /** How long a fast final waits for its revision. Default {@link REVISION_WAIT_MS}. */
  revisionWaitMs?: number;
  /** Liveness ping interval. Default {@link PING_INTERVAL_MS}. */
  pingIntervalMs?: number;
};

export class KugelSttError extends Error {}

/** The stream's WebSocket URL for an HTTP(S) API base. */
export function kugelSttUrl(apiBase: string): string {
  const base = apiBase.trim().replace(/\/+$/, "").replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://");
  return `${base}${STREAM_PATH}`;
}

/** The `config` frame: only what is set, so the service keeps its defaults for the rest. */
export function kugelSttConfigFrame(config: KugelSttPluginConfig): Record<string, unknown> {
  const turnDetection = config.turnDetection;
  if (turnDetection !== undefined && !SERVICE_TURN_DETECTION.has(turnDetection)) {
    throw new KugelSttError(
      `kugelaudio.stt({ turnDetection }) is "kugelturn" or "vad"; got ${JSON.stringify(turnDetection)}.`,
    );
  }
  if (config.sessionEndsTurn && (turnDetection !== undefined || config.turnDetectionLevel !== undefined)) {
    const option = turnDetection !== undefined ? "turnDetection" : "turnDetectionLevel";
    throw new KugelSttError(
      `defineAgent({ turnTaking: { endOfTurn: "pause" } }) ends the caller's turn in Curb, so kugelaudio.stt({ ${option} }) ` +
        'would do nothing; drop it, or use endOfTurn "auto" to let the service decide.',
    );
  }
  if (config.turnDetectionLevel !== undefined && turnDetection !== undefined && turnDetection !== "kugelturn") {
    throw new KugelSttError(
      'kugelaudio.stt({ turnDetectionLevel }) only works with turnDetection "kugelturn"; drop one of them.',
    );
  }
  if (config.speakerLabels !== undefined && typeof config.speakerLabels !== "boolean") {
    throw new KugelSttError(
      `kugelaudio.stt({ speakerLabels }) is true or false; got ${JSON.stringify(config.speakerLabels)}.`,
    );
  }
  if (config.speakerLabels && config.sessionEndsTurn) throw new KugelSttError(SPEAKER_LABELS_NEED_SERVICE_TURNS);
  const wait = config.revisionWaitMs;
  if (wait !== undefined && !(typeof wait === "number" && Number.isFinite(wait) && wait >= 0)) {
    throw new KugelSttError(
      `kugelaudio.stt({ revisionWaitMs }) is a number of milliseconds, 0 or more; got ${JSON.stringify(wait)}.`,
    );
  }
  const frame: Record<string, unknown> = {
    type: "config",
    sample_rate: KUGEL_STT_SAMPLE_RATE,
    model: KUGEL_STT_MODEL,
    // A turn waits for its revision's text and never reads its alternative spellings: without
    // them the revision is sent as soon as the text is ready (~100 ms sooner per turn). A
    // service that predates the field ignores it.
    word_alternatives: false,
  };
  if (config.language?.length) frame.language = config.language.length === 1 ? config.language[0] : config.language;
  // With sessionEndsTurn the service runs in its "vad" mode (see the header).
  if (config.sessionEndsTurn) frame.turn_detection = "vad";
  else if (turnDetection !== undefined) frame.turn_detection = turnDetection;
  if (config.turnDetectionLevel !== undefined) frame.turn_detection_level = config.turnDetectionLevel;
  if (config.boostedPhrases?.length) frame.boosted_phrases = config.boostedPhrases;
  if (config.dictionaryIds !== undefined) frame.dictionary_ids = config.dictionaryIds;
  if (config.projectId !== undefined) frame.project_id = config.projectId;
  if (config.speakerLabels) frame.speaker_labels = true;
  if (voiceTimingEnabled()) frame.report_utterance_timing = true;
  return frame;
}

export class KugelSTT extends stt.STT {
  label = "kugelaudio.STT";
  readonly config: KugelSttPluginConfig;
  /** The highest speaker number this call has used, over all its sockets. */
  speakersHeard = 0;
  /** A stream of this call has connected: from then on a refusal is only LiveKit's to retry. */
  hasConnected = false;

  constructor(config: KugelSttPluginConfig) {
    // manualFlush: LiveKit flushes the stream when its voice detector hears the caller stop,
    // and waits for the final that flush produces before it ends the turn.
    super({ streaming: true, interimResults: true, manualFlush: config.sessionEndsTurn === true });
    // Fail at construction, not on the first spoken turn of a live call.
    kugelSttConfigFrame(config);
    this.config = config;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected async _recognize(_buffer: unknown): Promise<stt.SpeechEvent> {
    throw new KugelSttError("Kugel STT is streaming-only; use stream().");
  }

  stream(options?: { connOptions?: APIConnectOptions }): KugelSpeechStream {
    return new KugelSpeechStream(this, this.config, options?.connOptions);
  }
}

type FrameTiming = {
  utterance_id: string;
  last_voiced_sample: number;
  frame_received_ms: number;
  frame_processed_ms: number;
  final_handoff_ms: number;
};

type ServerFrame = {
  utterance_timing?: FrameTiming;
  turn_end_inference_ms?: number;
  type?: string;
  partial_text?: string;
  is_final?: boolean;
  revises_final?: boolean;
  turn_end_reason?: string;
  decision_to_final_ms?: number;
  language?: string;
  error?: string;
  error_code?: string;
  code?: number;
  turn_index?: number;
  speaker?: string | null;
  speaker_parts?: { speaker: string | null; text: string }[];
};

/** One socket and the turn state that belongs to it. With `sessionEndsTurn` each turn
 * has its own, and the one before stays open until the service has sent its turn. */
type Link = {
  ws: WebSocket;
  /** START_OF_SPEECH was sent for the current turn (by a partial or by its final). */
  speechStarted: boolean;
  /** The fast final waiting for its revision. */
  pendingFinal: { text: string; timer: NodeJS.Timeout; at: number; boundary: number; labels?: TurnLabels; utteranceId?: string } | null;
  /** When the last non-empty fast final arrived, to time a revision that comes after its wait. */
  lastFinalAt: number | null;
  sentSamples: number;
  sentFrames?: { start: number; end: number; sentAt: number }[];
  /** An audio_chunk went out on this socket; without one there is no turn to end. */
  audioSent: boolean;
  /** end_of_speech went out: the service sends the open turn, then closes this socket. */
  ending: boolean;
  /** Every labelled turn of this socket, by the service's `turn_index`. */
  labels: Map<number, TurnLabels>;
  /** The call's speakers before this socket opened: its S1 is the call's S(base + 1). */
  speakerBase: number;
  heartbeat: NodeJS.Timeout | null;
  /** Ends a socket the service does not close after end_of_speech. */
  endTimer: NodeJS.Timeout | null;
  /** Resolves when the socket has closed. */
  closed: Promise<void>;
  resolveClosed: () => void;
};

export class KugelSpeechStream extends stt.SpeechStream {
  label = "kugelaudio.SpeechStream";
  private readonly config: KugelSttPluginConfig;
  private readonly plugin: KugelSTT;
  /** The socket the audio goes to. */
  private link: Link | null = null;
  /** Every open socket of this attempt: `link`, and those still delivering an ended turn. */
  private readonly links = new Set<Link>();
  /** Why this attempt has to end; the audio loop throws it at its next frame. */
  private failure: Error | null = null;
  /** The call is over: sockets close without that being a failure. */
  private draining = false;
  /** The connect timeout of LiveKit's options: a handshake that takes longer is a failed attempt. */
  private readonly connectTimeoutMs: number;

  constructor(sttImpl: KugelSTT, config: KugelSttPluginConfig, connOptions?: APIConnectOptions) {
    super(sttImpl, KUGEL_STT_SAMPLE_RATE, connOptions);
    this.config = config;
    this.plugin = sttImpl;
    this.connectTimeoutMs = (connOptions ?? DEFAULT_API_CONNECT_OPTIONS).timeoutMs;
  }

  private fail(error: Error): void {
    if (this.failure) return;
    logError("voice", error.message);
    this.failure = error;
  }

  private emit(type: stt.SpeechEventType, text?: string, boundary?: number, labels?: TurnLabels, utteranceId?: string): void {
    if (this.queue.closed) return;
    const event: stt.SpeechEvent = { type, ...(utteranceId ? { requestId: utteranceId } : {}) };
    if (text !== undefined) {
      event.alternatives = [
        {
          language: normalizeLanguage(this.config.language?.[0] ?? ""),
          text,
          startTime: 0,
          endTime: 0,
          confidence: 1,
        },
      ];
    }
    if (boundary !== undefined) finalBoundaryMs.set(event, boundary);
    if (labels) turnLabels.set(event, labels);
    this.queue.put(event);
  }

  private handleFrame(link: Link, raw: WebSocket.RawData): void {
    let frame: ServerFrame;
    try {
      frame = JSON.parse(raw.toString()) as ServerFrame;
    } catch {
      this.fail(new KugelSttError(`Kugel STT sent a frame that is not JSON: ${raw.toString().slice(0, 200)}`));
      return;
    }
    if (frame.error !== undefined) {
      const message = `Kugel STT refused the stream: ${frame.error} (${frame.error_code ?? frame.code ?? "no code"})`;
      // A server-side failure or a rate limit may pass on a new connection (ingress sends this
      // frame, then closes 1011 or 1013); a refused request (a 422 language, a 400 model) will not.
      const code = frame.code ?? 0;
      this.fail(code === 429 || code >= 500 ? new APIConnectionError({ message }) : new KugelSttError(message));
      return;
    }
    if (frame.type === "speaker_labels") {
      this.takeLabels(link, frame);
      return;
    }
    if (frame.type === "speaker_labels_stopped") {
      logError("voice", "kugel stt: speaker labels stopped; the transcript goes on without them until the stream reconnects");
      return;
    }
    const text = frame.partial_text?.trim() ?? "";
    // Known by `revises_final` alone, whatever its type: a revision sent without word alternatives
    // must still end the wait, or every turn would wait out `revisionWaitMs` on its fast final.
    if (frame.revises_final === true) {
      if (link.pendingFinal) {
        logInfo("voice", `stt revision after ${Math.round(performance.now() - link.pendingFinal.at)} ms`);
        link.lastFinalAt = null;
        this.settle(link, text);
      } else {
        // Its fast final was empty (the revision then invents words) or already stood in.
        const late = link.lastFinalAt === null ? "" : ` ${Math.round(performance.now() - link.lastFinalAt)} ms after its final`;
        link.lastFinalAt = null;
        logInfo("voice", `stt revision without a waiting final${late}, dropped: ${callText(text)}`);
      }
      return;
    }
    if (frame.type === "partial" && frame.is_final) {
      const reason = frame.turn_end_reason;
      if (reason === undefined || !TURN_END_REASONS.has(reason)) {
        this.fail(new KugelSttError(`Kugel STT ended a turn with an unknown turn_end_reason ${JSON.stringify(reason)}.`));
        return;
      }
      // A new final with one still waiting: the earlier turn's revision is not coming.
      if (link.pendingFinal) this.settle(link, link.pendingFinal.text);
      if (!text) {
        link.lastFinalAt = null;
        link.speechStarted = false; // no speech in this turn; its revision is dropped above
        return;
      }
      logInfo("voice", `stt final (${reason}), waiting for its revision: ${callText(text)}`);
      const waitMs = this.config.revisionWaitMs ?? REVISION_WAIT_MS;
      const timer = setTimeout(() => {
        if (!link.pendingFinal) return;
        logInfo("voice", `stt: no revision within ${waitMs} ms; the fast final stands`);
        this.settle(link, link.pendingFinal.text);
      }, waitMs);
      link.lastFinalAt = performance.now();
      // This is the first final. By the time its revision arrives the caller may
      // already be saying something else. Subtract just the reported server
      // processing time. Network delay is unknown. Ignore implausible offsets.
      const cost = frame.decision_to_final_ms;
      const elapsed = typeof cost === "number" && cost >= 0 && cost <= REVISION_WAIT_MS ? cost : 0;
      const timing = frame.utterance_timing;
      const sent = timing && link.sentFrames?.find(
        ({ start, end }) => start <= timing.last_voiced_sample && timing.last_voiced_sample < end,
      );
      const utteranceId = sent && timing && /^[a-f0-9]{32}$/.test(timing.utterance_id) ? timing.utterance_id : undefined;
      if (utteranceId && sent && timing && Number.isFinite(timing.frame_received_ms) && Number.isFinite(timing.frame_processed_ms)) {
        logInfo("voice-timing", JSON.stringify({
          utteranceId,
          lastVoicedSample: timing.last_voiced_sample,
          frameSentMs: sent.sentAt,
          asrFrameReceivedMs: timing.frame_received_ms,
          asrFrameProcessedMs: timing.frame_processed_ms,
          asrFinalHandoffMs: Number.isFinite(timing.final_handoff_ms) ? timing.final_handoff_ms : undefined,
          asrScoringMs: Number.isFinite(frame.turn_end_inference_ms) ? frame.turn_end_inference_ms : undefined,
          sttFinalReceivedMs: link.lastFinalAt,
        }));
      }
      link.pendingFinal = {
        text, timer, at: link.lastFinalAt, boundary: link.lastFinalAt - elapsed,
        labels: this.labelsOf(link, frame), utteranceId,
      };
      return;
    }
    if (frame.type === "partial") {
      if (!text) return;
      if (!link.speechStarted) {
        link.speechStarted = true;
        this.emit(stt.SpeechEventType.START_OF_SPEECH);
      }
      this.emit(stt.SpeechEventType.INTERIM_TRANSCRIPT, text);
    }
    // Other frames (word alternatives without a revision) carry nothing a LiveKit turn uses.
  }

  /** The labels of the turn a frame belongs to; undefined when the stream is not labelled. */
  private labelsOf(link: Link, frame: ServerFrame): TurnLabels | undefined {
    if (!this.config.speakerLabels || typeof frame.turn_index !== "number") return undefined;
    let labels = link.labels.get(frame.turn_index);
    if (!labels) link.labels.set(frame.turn_index, (labels = new TurnLabels()));
    return labels;
  }

  /** A closed turn's settled labels, before or after the turn itself was handed to LiveKit. */
  private takeLabels(link: Link, frame: ServerFrame): void {
    // Once the stream is over so is the call's record. A socket of an ended attempt counts its
    // speakers from an old base, which the new socket may have passed.
    if (this.queue.closed || !this.links.has(link)) return;
    const speakers = readTurnSpeakers(frame, (label) => {
      const number = Number(/^S(\d+)$/.exec(label)?.[1] ?? Number.NaN);
      if (Number.isNaN(number)) return label;
      this.plugin.speakersHeard = Math.max(this.plugin.speakersHeard, link.speakerBase + number);
      return `S${link.speakerBase + number}`;
    });
    if (speakers) this.labelsOf(link, frame)?.set(speakers);
  }

  /** The turn's text is decided: hand it to LiveKit as the final transcript. */
  private settle(link: Link, text: string): void {
    const boundary = link.pendingFinal?.boundary;
    const labels = link.pendingFinal?.labels;
    const utteranceId = link.pendingFinal?.utteranceId;
    if (link.pendingFinal) clearTimeout(link.pendingFinal.timer);
    link.pendingFinal = null;
    if (!text) {
      logInfo("voice", "stt turn dropped: its revision is empty");
      link.speechStarted = false;
      return;
    }
    logInfo("voice", `stt turn: ${callText(text)}`);
    if (!link.speechStarted) this.emit(stt.SpeechEventType.START_OF_SPEECH);
    this.emit(stt.SpeechEventType.FINAL_TRANSCRIPT, text, boundary, labels, utteranceId);
    this.emit(stt.SpeechEventType.END_OF_SPEECH);
    link.speechStarted = false;
  }

  /** Opens a socket and sends the config frame; rejects with the refusal's HTTP status. */
  private connect(): Promise<Link> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(kugelSttUrl(this.config.apiBase), {
        headers: { Authorization: `Bearer ${this.config.apiKey}` },
        // A server that accepts the TCP connection but never answers the upgrade fails the
        // attempt (ws emits an error) instead of leaving the call deaf.
        handshakeTimeout: this.connectTimeoutMs,
        ...(this.config.proxyUrl ? { agent: new HttpsProxyAgent(this.config.proxyUrl) } : {}),
      });
      ws.once("unexpected-response", (_request, response) => {
        let body = "";
        response.on("data", (chunk: Buffer) => (body += chunk.toString()));
        response.on("end", () => {
          const status = response.statusCode ?? -1;
          reject(
            new APIStatusError({
              message: `Kugel STT refused the connection: HTTP ${status} ${body.slice(0, 300)}`.trim(),
              // A wrong key, no credit or no permission stays wrong on retry; a rate limit or
              // an unavailable service may not.
              options: { statusCode: status, retryable: status === 429 || status >= 500 },
            }),
          );
        });
      });
      ws.once("error", (error) =>
        reject(new APIConnectionError({ message: `Kugel STT connection failed: ${error.message}` })),
      );
      ws.once("open", () => {
        ws.removeAllListeners("error");
        let resolveClosed = (): void => {};
        const closed = new Promise<void>((done) => (resolveClosed = done));
        const link: Link = {
          ws,
          speechStarted: false,
          pendingFinal: null,
          lastFinalAt: null,
          sentSamples: 0,
          sentFrames: voiceTimingEnabled() ? [] : undefined,
          audioSent: false,
          ending: false,
          labels: new Map(),
          speakerBase: this.plugin.speakersHeard,
          heartbeat: null,
          endTimer: null,
          closed,
          resolveClosed,
        };
        this.links.add(link);
        this.plugin.hasConnected = true;
        ws.on("error", (error) =>
          this.fail(new APIConnectionError({ message: `Kugel STT socket error: ${error.message}` })),
        );
        ws.on("message", (raw) => this.handleFrame(link, raw));
        ws.on("close", (code, reason) => this.handleClose(link, code, reason.toString()));
        this.startHeartbeat(link);
        ws.send(JSON.stringify(kugelSttConfigFrame(this.config)));
        resolve(link);
      });
    });
  }

  /** A half-open connection is silent forever; an unanswered ping ends it (close 1006, retried). */
  private startHeartbeat(link: Link): void {
    let answered = true;
    link.ws.on("pong", () => (answered = true));
    link.heartbeat = setInterval(() => {
      if (!answered) {
        logError("voice", "kugel stt: no pong within the ping interval; reconnecting");
        link.ws.terminate();
        return;
      }
      answered = false;
      link.ws.ping();
    }, this.config.pingIntervalMs ?? PING_INTERVAL_MS);
  }

  private stopTimers(link: Link): void {
    if (link.heartbeat) clearInterval(link.heartbeat);
    link.heartbeat = null;
    if (link.endTimer) clearTimeout(link.endTimer);
    link.endTimer = null;
  }

  private handleClose(link: Link, code: number, reason: string): void {
    // A socket of an attempt that is over (its cleanup closed it): nothing depends on it.
    if (!this.links.delete(link)) return;
    if (link === this.link) this.link = null;
    this.stopTimers(link);
    // A final that already arrived is the caller's turn whatever happens to the socket next
    // (ingress sends it right before closing 1012 for a restart); its revision is not coming.
    if (link.pendingFinal) this.settle(link, link.pendingFinal.text);
    link.resolveClosed();
    if (this.draining) return;
    // The close the service answers end_of_speech with: the turn it carried has been sent.
    if (link.ending && code === 1000) return;
    const message = `Kugel STT closed the stream: ${code} ${reason}`.trim();
    this.fail(
      code === 1000 || !RETRYABLE_CLOSES.has(code)
        ? new APIConnectionError({ message, options: { retryable: false } })
        : new APIConnectionError({ message }),
    );
  }

  private send(chunk: Buffer): void {
    const link = this.link;
    if (!link) return;
    const message = JSON.stringify({ type: "audio_chunk", audio_b64: chunk.toString("base64") });
    if (link.sentFrames) {
      const start = link.sentSamples;
      link.sentSamples += chunk.length / 2;
      link.sentFrames.push({ start, end: link.sentSamples, sentAt: performance.now() });
      if (link.sentFrames.length > 512) link.sentFrames.shift();
    }
    link.ws.send(message);
    link.audioSent = true;
  }

  /** Tells the service the turn on this socket is over; it sends the turn, then closes. */
  private sendEndOfSpeech(link: Link): void {
    link.ending = true;
    link.ws.send(JSON.stringify({ type: "end_of_speech" }));
  }

  /**
   * `sessionEndsTurn`: the session's voice detector heard the caller stop. Ends the turn
   * on the open socket and moves the audio to a new one, since the service closes a socket
   * after `end_of_speech`. Audio that arrives while the new socket opens waits in the input.
   */
  private async endTurn(): Promise<void> {
    const ended = this.link;
    // No audio since this socket opened: there is no turn to end, and end_of_speech on an
    // empty stream is refused (close 1008).
    if (!ended || !ended.audioSent || ended.ws.readyState !== WebSocket.OPEN) return;
    const at = performance.now();
    this.sendEndOfSpeech(ended);
    ended.endTimer = setTimeout(() => {
      logError("voice", `kugel stt: no close within ${DRAIN_TIMEOUT_MS} ms of end_of_speech; reconnecting`);
      ended.ws.terminate();
    }, DRAIN_TIMEOUT_MS);
    this.link = null;
    // If this connect fails, the attempt ends and `run()` lets the ended turn be delivered first.
    this.link = await this.connect();
    logInfo("voice", `stt turn ended by the voice detector; next socket open after ${Math.round(performance.now() - at)} ms`);
  }

  /**
   * LiveKit reports a retryable refusal only after the stream's last try, seconds later. A call
   * that never connected needs each one to tell its caller in time (`failed-call.ts`).
   */
  private reportRefusal(error: unknown): void {
    if (this.plugin.hasConnected || !(error instanceof APIStatusError) || !error.retryable) return;
    // An `error` event nobody listens to would throw.
    if (this.plugin.listenerCount("error") === 0) return;
    this.plugin.emit("error", { type: "stt_error", timestamp: Date.now(), label: this.plugin.label, error, recoverable: true });
  }

  protected async run(): Promise<void> {
    // LiveKit may run this again after a retryable failure: start each attempt clean.
    this.failure = null;
    this.draining = false;
    const endsTurns = this.config.sessionEndsTurn === true;
    let pending = Buffer.alloc(0);
    try {
      this.link = await this.connect().catch((error: unknown) => {
        this.reportRefusal(error);
        throw error;
      });
      logInfo("voice", "kugel stt stream started");
      for await (const item of this.input) {
        if (this.failure) throw this.failure;
        if (item === stt.SpeechStream.FLUSH_SENTINEL) {
          if (pending.length > 0) this.send(pending);
          pending = Buffer.alloc(0);
          if (endsTurns) await this.endTurn();
          continue;
        }
        const frame = item as AudioFrame;
        pending = Buffer.concat([pending, Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength)]);
        while (pending.length >= CHUNK_BYTES) {
          this.send(pending.subarray(0, CHUNK_BYTES));
          pending = pending.subarray(CHUNK_BYTES);
        }
      }
      if (this.failure) throw this.failure;
      if (pending.length > 0) this.send(pending);
      await this.drain();
    } finally {
      // Any other way out (a failed socket, a failed connect, a throw): the turns that already
      // ended are still the caller's, so the sockets delivering them get the drain window first.
      if (!this.draining) await this.awaitDelivery();
      const links = [...this.links];
      this.links.clear();
      this.link = null;
      for (const link of links) {
        this.stopTimers(link);
        // A final that arrived is the caller's turn even without its revision: it stands.
        if (link.pendingFinal) this.settle(link, link.pendingFinal.text);
        link.ws.close();
      }
    }
  }

  /** Waits, at most the drain window, for every socket that is delivering an ended turn to close. */
  private async awaitDelivery(): Promise<void> {
    const delivering = [...this.links].filter((link) => link.ending);
    if (delivering.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(delivering.map((link) => link.closed)),
      new Promise<void>((resolve) => {
        // KEEP-JUSTIFIED: a server that does not close within the drain window only costs that
        // turn's revision; its fast final is settled by the cleanup, which closes the socket.
        timer = setTimeout(resolve, DRAIN_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  /** End of the call: end the last turn and let the server send its final before closing. */
  private async drain(): Promise<void> {
    this.draining = true;
    const last = this.link;
    // No audio, no turn: end_of_speech on an empty stream is refused (close 1008). A call
    // nobody joined ends here; the socket is closed normally by the cleanup.
    if (last && last.audioSent && last.ws.readyState === WebSocket.OPEN) this.sendEndOfSpeech(last);
    // A final whose revision did not come before the close stands: the cleanup settles it.
    await this.awaitDelivery();
  }
}
