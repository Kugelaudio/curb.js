import { randomUUID } from "node:crypto";
import { HttpsProxyAgent } from "https-proxy-agent";
import WebSocket from "ws";
import { logInfo } from "../log.js";

/**
 * KugelAudio `/ws/tts/multi` client (wire protocol and context lifecycle):
 *
 * One persistent WebSocket, one context per assistant turn. Callers stream
 * raw LLM deltas; the ingress buffers text and admits complete sentences
 * itself, so audio for sentence N starts while the LLM is still producing
 * sentence N+1. Barge-in (`flush`) sends `close_context immediate=true`: the
 * server cancels in-flight generation and late frames are dropped by
 * context id.
 */
export type KugelTtsConfig = {
  apiBase: string;
  apiKey: string;
  voiceId: number;
  modelId: string;
  sampleRate: number;
  /** ISO 639-1 (avoids ~60–150ms auto-detect when normalize=true). */
  language: string;
  /** HTTP CONNECT proxy supplied by the hosted runner's egress policy. */
  proxyUrl?: string;
  /** Pronunciation dictionaries to apply, by id. The service requires
   * `projectId` alongside a selection and rejects the request without it. */
  dictionaryIds?: number[];
  /** KugelAudio project id, required whenever `dictionaryIds` is set. */
  projectId?: number;
};

/** One aligned word of a turn's speech, in seconds from the turn's first
 * audio sample (chunk-relative service times are rebased here). */
export type TtsWordTimestamp = { word: string; startSec: number; endSec: number };

export type KugelTtsHandlers = {
  /** Base64 PCM16 for one turn — passed through as received. */
  onAudio: (audioBase64: string, turnId: number) => void;
  onError: (message: string, turnId: number) => void;
  /** A turn's context finished draining (all audio delivered). Optional —
   * the streaming voice session doesn't need it; one-shot synthesis does. */
  onDone?: (turnId: number) => void;
  /** Word-aligned timestamps for a turn's audio, absolute within the turn.
   * Providing this handler opts the session into server-side alignment
   * (`word_timestamps: true`); it fires once per sentence chunk. */
  onWordTimestamps?: (turnId: number, words: TtsWordTimestamp[]) => void;
};

/** Backoff for the ingress's per-key concurrency limit: the first wait, doubled
 * per refusal, until the waits add up to the budget. */
export type ConcurrencyRetry = { firstDelayMs: number; budgetMs: number };

const DEFAULT_CONCURRENCY_RETRY: ConcurrencyRetry = { firstDelayMs: 100, budgetMs: 5000 };

/** The ingress's refusal when the key's organization already runs its maximum
 * of concurrent generations. It arrives without a context
 * id, and the ingress closes the socket right after it (4029). A runner serves
 * several calls on one key, so this means "wait", not "fail". Other rate
 * limits (requests per minute) are not retried. */
const CONCURRENCY_LIMIT_ERROR = /^Concurrent generation limit reached \(\d+\)$/;

type TurnContext = {
  contextId: string;
  turnId: number;
  socket: WebSocket;
  /** Audio bytes seen per sentence chunk — rebases each chunk's word
   * timestamps (chunk-relative) onto the turn's timeline. The service sends
   * a chunk's timestamps only after all of its audio frames. */
  bytesByChunk: Map<number, number>;
  /** All text sent for this context, so a context refused at admission can be
   * replayed whole on a fresh socket. */
  text: string;
  /** `endInput` ran: a replay ends with flush + close as well. */
  inputEnded: boolean;
  /** `flushInput` ran and no text followed: a replay flushes as well. */
  flushed: boolean;
  /** Refused by the concurrency limit and waiting to replay; deltas collect
   * in `text` instead of going out. */
  awaitingRetry: boolean;
  retryAttempts: number;
  retryWaitedMs: number;
};

type ServerFrame = {
  context_id?: string;
  audio?: string;
  chunk_id?: number;
  /** The sentence as sent, which `original_char_*` of each word points into. */
  original_text?: string;
  word_timestamps?: Array<{
    word?: string;
    start_ms?: number;
    end_ms?: number;
    original_char_start?: number;
    original_char_end?: number;
  }>;
  context_closed?: boolean;
  session_closed?: boolean;
  error?: string;
};

/**
 * A frame's words with their times, spelled as the text that was sent. The service times
 * what it pronounced ("two p.m.", "N-one"), which is not what a caption or the transcript
 * should read, and says where in `original_text` each word came from. Words that came from
 * the same span are one word, and text no word covers goes with the next one.
 */
export function timedWords(frame: Pick<ServerFrame, "original_text" | "word_timestamps">): TtsWordTimestamp[] {
  const entries = (frame.word_timestamps ?? []).flatMap(
    ({ word, start_ms, end_ms, original_char_start: from, original_char_end: to }) =>
      typeof word === "string" && typeof start_ms === "number" && typeof end_ms === "number"
        ? [{ word, startSec: start_ms / 1000, endSec: end_ms / 1000, from, to }]
        : [],
  );
  // Code points, which is what the service counts.
  const original = Array.from(frame.original_text ?? "");
  const spans: Array<{ from: number; to: number; startSec: number; endSec: number }> = [];
  for (const { from, to, startSec, endSec } of entries) {
    if (original.length === 0 || from === undefined || to === undefined) {
      return entries.map(({ word, startSec, endSec }) => ({ word, startSec, endSec }));
    }
    const last = spans.at(-1);
    if (last && from < last.to) {
      last.to = Math.max(last.to, to);
      last.endSec = endSec;
    } else {
      spans.push({ from, to, startSec, endSec });
    }
  }
  return spans.map(({ to, startSec, endSec }, index) => ({
    word: original
      .slice(spans[index - 1]?.to ?? 0, index === spans.length - 1 ? original.length : to)
      .join("")
      .trim(),
    startSec,
    endSec,
  }));
}

export class KugelTtsSession {
  private readonly config: KugelTtsConfig;
  private readonly handlers: KugelTtsHandlers;
  private ws: WebSocket | null = null;
  private connecting: { socket: WebSocket; promise: Promise<WebSocket> } | null = null;
  /** Contexts still routing audio (input may already be closed). Frames for
   * ids not in here are late frames from a barge-in — dropped. */
  private readonly contexts = new Map<string, TurnContext>();
  /** Contexts cancelled by barge-in whose word timestamps may still arrive —
   * alignment of the last generated chunk lands after the cancel, and a cut
   * turn is exactly when the caller needs its word times. Audio for these
   * stays dropped. Bounded to the most recent few. */
  private readonly retired = new Map<string, TurnContext>();
  private readonly turns = new Map<number, TurnContext>();
  /** Serializes outbound frames: a context's first message carries the voice
   * config and must not interleave with later deltas. */
  private sendChain: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly retry: ConcurrencyRetry;
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    config: KugelTtsConfig,
    handlers: KugelTtsHandlers,
    retry: ConcurrencyRetry = DEFAULT_CONCURRENCY_RETRY,
  ) {
    this.config = config;
    this.handlers = handlers;
    this.retry = retry;
  }

  /** Prewarm the socket so the first turn skips the WS handshake. */
  async connect(): Promise<void> {
    await this.ensureWs();
  }

  /** Stream one LLM delta for the given turn; opens the turn's context on
   * the first delta. */
  streamInput(turnId: number, text: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed || !text) return;
      const current = this.turns.get(turnId);
      if (current?.inputEnded) return;
      if (current) {
        current.text += text;
        current.flushed = false;
        if (!current.awaitingRetry) {
          this.sendJson(current.socket, { context_id: current.contextId, text });
        }
        return;
      }

      const askedAt = performance.now();
      const ws = await this.ensureWs();
      if (this.closed) return;
      const waited = performance.now() - askedAt;
      // Only when it cost something: a prewarmed socket returns instantly and
      // logging that every delta would bury the case that matters.
      if (waited > 5) {
        logInfo("voice", `tts socket wait ${Math.round(waited)}ms @${Math.round(performance.now())}`);
      }

      const contextId = randomUUID().replaceAll("-", "").slice(0, 12);
      logInfo("voice", `tts context open @${Math.round(performance.now())}`);
      const opened: TurnContext = {
        contextId,
        turnId,
        socket: ws,
        bytesByChunk: new Map(),
        text,
        inputEnded: false,
        flushed: false,
        awaitingRetry: false,
        retryAttempts: 0,
        retryWaitedMs: 0,
      };
      this.contexts.set(contextId, opened);
      this.turns.set(turnId, opened);
      this.sendJson(ws, this.openFrame(contextId, text));
    });
  }

  /** First message of a context: it carries the voice/session config. */
  private openFrame(contextId: string, text: string): Record<string, unknown> {
    return {
      context_id: contextId,
      text,
      model_id: this.config.modelId,
      sample_rate: this.config.sampleRate,
      normalize: true,
      language: this.config.language,
      // Server-side forced alignment costs an extra engine RPC per
      // sentence — only ask for it when someone is listening.
      word_timestamps: this.handlers.onWordTimestamps !== undefined,
      voice_settings: { voice_id: this.config.voiceId },
      // Pronunciation dictionaries, sent only when authored. The service
      // treats `dictionary_ids: []` as an explicit opt-out rather than
      // "unset", so an empty array must not be sent in place of nothing.
      ...(this.config.projectId !== undefined
        ? { project_id: this.config.projectId }
        : {}),
      ...(this.config.dictionaryIds?.length
        ? { dictionary_ids: this.config.dictionaryIds }
        : {}),
    };
  }

  /** Synthesize all text sent so far; the turn stays open for more. */
  flushInput(turnId: number): Promise<void> {
    return this.enqueue(async () => {
      const context = this.turns.get(turnId);
      if (!context || context.inputEnded) return;
      context.flushed = true;
      // A replay sends the flush itself.
      if (context.awaitingRetry) return;
      this.sendJson(context.socket, { context_id: context.contextId, text: "", flush: true });
    });
  }

  /** Flush the turn's sentence buffer and let its audio drain. */
  endInput(turnId: number): Promise<void> {
    return this.enqueue(async () => {
      const context = this.turns.get(turnId);
      if (!context || context.inputEnded) return;
      context.inputEnded = true;
      // A replay sends flush + close itself.
      if (context.awaitingRetry) return;
      const { contextId, socket } = context;
      logInfo("voice", `tts flush @${Math.round(performance.now())}`);
      this.sendJson(socket, { context_id: contextId, text: "", flush: true });
      this.sendJson(socket, { close_context: true, context_id: contextId });
    });
  }

  /** Cancel one turn, or every in-flight turn when closing the session. */
  flush(turnId?: number): Promise<void> {
    return this.enqueue(async () => {
      const context = turnId === undefined ? undefined : this.turns.get(turnId);
      const cancelled = turnId === undefined ? [...this.contexts.values()] : context ? [context] : [];
      for (const turn of cancelled) {
        const { contextId, socket } = turn;
        this.finishContext(contextId);
        this.retire(contextId, turn);
        if (!turn.awaitingRetry) {
          this.sendJson(socket, { close_context: true, context_id: contextId, immediate: true });
        }
      }
    });
  }

  private retire(contextId: string, context: TurnContext): void {
    this.retired.set(contextId, context);
    while (this.retired.size > 4) {
      const oldest = this.retired.keys().next().value;
      if (oldest === undefined) break;
      this.retired.delete(oldest);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.retryTimers) clearTimeout(timer);
    this.retryTimers.clear();
    const connecting = this.connecting;
    if (connecting) {
      connecting.socket.terminate();
      await connecting.promise.catch(() => {
        // Terminating an upgrade rejects the handshake and unblocks queued writes.
      });
    }
    await this.flush();
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState === WebSocket.OPEN) {
      this.sendJson(ws, { close_socket: true });
      ws.close();
    }
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const next = this.sendChain.then(operation);
    // Keep the chain alive after a failed operation; the error still reaches
    // the caller through `next`.
    this.sendChain = next.catch(() => undefined);
    return next;
  }

  private sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  }

  private ensureWs(): Promise<WebSocket> {
    if (this.closed) return Promise.reject(new Error("Kugel TTS session is closed."));
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve(this.ws);
    if (this.connecting) return this.connecting.promise;

    const base = this.config.apiBase
      .replace("https://", "wss://")
      .replace("http://", "ws://")
      .replace(/\/+$/, "");
    const url = `${base}/ws/tts/multi?api_key=${encodeURIComponent(this.config.apiKey)}`;

    const ws = new WebSocket(
      url,
      this.config.proxyUrl ? { agent: new HttpsProxyAgent(this.config.proxyUrl) } : undefined,
    );
    const promise = new Promise<WebSocket>((resolve, reject) => {
      let opened = false;
      ws.on("open", () => {
        opened = true;
        this.connecting = null;
        if (this.closed) ws.close();
        else this.ws = ws;
        resolve(ws);
      });
      ws.on("message", (data) => this.handleFrame(ws, data.toString()));
      ws.on("error", (error) => {
        if (opened) return;
        this.connecting = null;
        reject(new Error(`Kugel TTS connection failed: ${error.message}`, { cause: error }));
      });
      ws.on("close", () => {
        if (this.ws === ws) this.ws = null;
        if (this.closed) return;
        const inFlight = this.activeContexts(ws);
        for (const context of inFlight) {
          this.failContext(context, `Kugel TTS connection closed with ${inFlight.length} context(s) in flight.`);
        }
      });
    });
    this.connecting = { socket: ws, promise };
    return promise;
  }

  private activeContexts(ws: WebSocket): TurnContext[] {
    return [...this.contexts.values()].filter((turn) => turn.socket === ws && !turn.awaitingRetry);
  }

  private failContext(context: TurnContext, message: string): void {
    this.sendJson(context.socket, { close_context: true, context_id: context.contextId, immediate: true });
    this.finishContext(context.contextId);
    this.handlers.onError(message, context.turnId);
  }

  private handleFrame(ws: WebSocket, raw: string): void {
    if (this.closed) return;
    let frame: ServerFrame;
    try {
      frame = JSON.parse(raw) as ServerFrame;
      if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
        throw new Error("Expected a frame object.");
      }
    } catch {
      for (const context of this.activeContexts(ws)) this.failContext(context, "Kugel TTS sent an invalid frame.");
      return;
    }
    if (frame.session_closed) return;
    const contextId = frame.context_id;
    const context = contextId ? this.contexts.get(contextId) : undefined;
    if (context && (context.socket !== ws || context.awaitingRetry)) return;

    if (frame.error && CONCURRENCY_LIMIT_ERROR.test(frame.error)) {
      this.deferRefusedContexts(ws, frame.error, contextId);
      return;
    }
    if (frame.error) {
      const message = `Kugel TTS server error: ${frame.error}`;
      if (context) {
        this.failContext(context, message);
      } else if (!contextId) {
        for (const turn of this.activeContexts(ws)) this.failContext(turn, message);
      }
      return;
    }
    if (!contextId) return;
    if (!context) {
      // Late frame after barge-in: audio is dropped, but word timestamps for
      // a just-cancelled context still matter — they say what was heard.
      const cancelled = this.retired.get(contextId);
      if (cancelled?.socket === ws && frame.word_timestamps && this.handlers.onWordTimestamps) {
        const words = this.rebaseWordTimestamps(cancelled, frame);
        if (words.length > 0) this.handlers.onWordTimestamps(cancelled.turnId, words);
      }
      return;
    }
    if (frame.audio) {
      if (context.bytesByChunk.size === 0) {
        // The number that matters: everything before it is ours, everything
        // after it is playout.
        logInfo("voice", `tts first frame @${Math.round(performance.now())}`);
      }
      const chunkId = typeof frame.chunk_id === "number" ? frame.chunk_id : 0;
      context.bytesByChunk.set(
        chunkId,
        (context.bytesByChunk.get(chunkId) ?? 0) + Buffer.byteLength(frame.audio, "base64"),
      );
      this.handlers.onAudio(frame.audio, context.turnId);
    }
    if (frame.word_timestamps && this.handlers.onWordTimestamps) {
      const words = this.rebaseWordTimestamps(context, frame);
      if (words.length > 0) this.handlers.onWordTimestamps(context.turnId, words);
    }
    if (frame.context_closed) {
      this.finishContext(contextId);
      this.handlers.onDone?.(context.turnId);
    }
  }

  /** The key is at its concurrency limit: replay the refused context(s) on a
   * fresh socket after a doubling backoff, so the utterance plays late instead
   * of never. Past the budget the turn fails through `onError`, once. */
  private deferRefusedContexts(ws: WebSocket, error: string, contextId?: string): void {
    // The ingress closes this socket after the refusal; send nothing more on it.
    if (this.ws === ws) this.ws = null;
    ws.close();
    for (const context of this.activeContexts(ws)) {
      if (contextId && contextId !== context.contextId) continue;
      if (context.bytesByChunk.size > 0) {
        this.failContext(context, `Kugel TTS server error: ${error} (turn already delivered audio)`);
        continue;
      }
      const delayMs = Math.min(
        this.retry.firstDelayMs * 2 ** context.retryAttempts,
        this.retry.budgetMs - context.retryWaitedMs,
      );
      if (delayMs <= 0) {
        this.finishContext(context.contextId);
        this.handlers.onError(
          `Kugel TTS server error: ${error} (still refused after ${context.retryWaitedMs}ms of retries)`,
          context.turnId,
        );
        continue;
      }
      context.awaitingRetry = true;
      context.retryAttempts += 1;
      context.retryWaitedMs += delayMs;
      logInfo("voice", `tts concurrency limit, retry ${context.retryAttempts} in ${delayMs}ms`);
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        void this.replay(context).catch((error: unknown) => {
          this.finishContext(context.contextId);
          if (!this.closed) {
            this.handlers.onError(error instanceof Error ? error.message : String(error), context.turnId);
          }
        });
      }, delayMs);
      this.retryTimers.add(timer);
    }
  }

  /** Re-send a refused context whole: its config, all text so far, and the
   * flush + close when its input already ended. */
  private replay(context: TurnContext): Promise<void> {
    return this.enqueue(async () => {
      // The turn may have been cancelled while it waited.
      if (this.closed || this.contexts.get(context.contextId) !== context) return;
      const ws = await this.ensureWs();
      if (this.closed) return;
      context.socket = ws;
      context.awaitingRetry = false;
      context.bytesByChunk.clear();
      this.sendJson(ws, this.openFrame(context.contextId, context.text));
      if (context.inputEnded || context.flushed) {
        this.sendJson(ws, { context_id: context.contextId, text: "", flush: true });
      }
      if (context.inputEnded) {
        this.sendJson(ws, { close_context: true, context_id: context.contextId });
      }
    });
  }

  /** Chunk word times are relative to that chunk's audio; shift them by the
   * duration of every earlier chunk so they land on the turn's timeline.
   * Safe because the service emits a chunk's timestamps only after all of
   * its audio frames (16-bit mono PCM → bytes/2/rate = seconds). */
  private rebaseWordTimestamps(context: TurnContext, frame: ServerFrame): TtsWordTimestamp[] {
    const chunkId = typeof frame.chunk_id === "number" ? frame.chunk_id : 0;
    let bytesBefore = 0;
    for (const [id, bytes] of context.bytesByChunk) {
      if (id < chunkId) bytesBefore += bytes;
    }
    const offsetSec = bytesBefore / 2 / this.config.sampleRate;
    return timedWords(frame).map(({ word, startSec, endSec }) => ({
      word,
      startSec: offsetSec + startSec,
      endSec: offsetSec + endSec,
    }));
  }

  private finishContext(contextId: string): void {
    const context = this.contexts.get(contextId);
    if (!context) return;
    this.contexts.delete(contextId);
    this.turns.delete(context.turnId);
  }
}
