/**
 * A browser call over the page's own WebSocket (`../call-room.ts`): the voice session's audio
 * and transcripts as raw PCM and JSON frames (`../../../local-voice-wire.ts`), no WebRTC, no
 * media server. `curb dev`'s calls run on it unless the environment names a LiveKit.
 *
 * The LiveKit `AgentSession` runs exactly as it does in a room: the same VAD, endpointing,
 * interruption and transcription synchronizer. Only the three sinks a room would provide
 * are replaced: an `AudioInput` fed by the page's microphone frames, an `AudioOutput` that
 * sends the agent's voice to the page and learns from it how much actually played, and the
 * transcript sinks. The agents framework's own console mode is built the same way.
 */

import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import { voice } from "@livekit/agents";
import { AudioFrame, AudioResampler } from "@livekit/rtc-node";
import type { RawData, WebSocket, WebSocketServer } from "ws";
import {
  LOCAL_VOICE_INPUT_SAMPLE_RATE,
  LOCAL_VOICE_OUTPUT_SAMPLE_RATE,
  parseLocalVoiceClientMessage,
  type LocalVoiceClientMessage,
  type LocalVoiceServerMessage,
} from "../../../local-voice-wire.js";
import { logError, logInfo } from "../../log.js";
import { parseUrlOrNull } from "../../request-url.js";
import type { VoiceCallRoom } from "../call-room.js";
import type { GuardTrace } from "../guard-trace.js";
import type { CallParticipant } from "../livekit-host/call-opening.js";
import type { TransferAudioSink } from "../livekit-host/transfer-audio.js";
import { createSynchronizer, type Synchronizer, type TranscriptSink } from "./synchronizer.js";

/** The page's participant: one browser tab, never a phone line or a transfer target. */
const PAGE_PARTICIPANT: CallParticipant = { identity: "browser" };

/** How long a released hold waits to hear how much had played before it plays on by the clock. */
const HOLD_ANSWER_MS = 500;
/** The length of the silence that reopens a segment with nothing left to play. */
const SILENCE_MS = 20;
/**
 * How long past a segment's own length the page may take to say it played. A page that
 * never answers (a crashed tab whose socket is still open) would otherwise hold the reply,
 * and every turn after it, forever.
 */
const PLAYOUT_REPORT_SLACK_MS = 5_000;

type Send = (message: LocalVoiceServerMessage | Buffer) => void;

/** The page's microphone, as the session's audio input. */
export class PageAudioInput extends voice.AudioInput {
  private controller: ReadableStreamDefaultController<AudioFrame> | null = null;
  private closed = false;
  /** Every frame goes through this before the session hears it (`../livekit-host/echo-guard.ts`). */
  filter: ((frame: AudioFrame) => AudioFrame) | null = null;

  constructor() {
    super();
    this.multiStream.addInputStream(
      new ReadableStream<AudioFrame>({
        start: (controller) => {
          this.controller = controller;
        },
      }),
    );
  }

  /** One frame of 16-bit mono PCM at {@link LOCAL_VOICE_INPUT_SAMPLE_RATE}. */
  push(pcm: Buffer): void {
    if (this.closed || !this.controller) return;
    if (pcm.byteLength % 2 !== 0) {
      throw new Error(`a microphone frame of ${pcm.byteLength} bytes is not 16-bit PCM`);
    }
    // Copied: the socket reuses its buffer, and Int16Array needs an aligned offset.
    const samples = new Int16Array(pcm.byteLength / 2);
    new Uint8Array(samples.buffer).set(pcm);
    const frame = new AudioFrame(samples, LOCAL_VOICE_INPUT_SAMPLE_RATE, 1, samples.length);
    this.controller.enqueue(this.filter ? this.filter(frame) : frame);
  }

  override async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.controller?.close();
    }
    await super.close();
  }
}

/** What the page says about the segment being played: done, or cut after `playedMs`. */
type PlayoutReport = LocalVoiceClientMessage;

/**
 * The agent's voice, sent to the page. A segment ends at `flush` (played to its end) or
 * `clearBuffer` (a barge-in); either way the PAGE says how much of it played, because only
 * the page knows: the server pushes audio faster than real time, so its own clock says
 * nothing about what the caller heard. That figure is what cuts an interrupted reply's
 * transcript to the words actually spoken.
 */
export class PageAudioOutput extends voice.AudioOutput {
  trace: GuardTrace | undefined;
  private pushedMs = 0;
  private startedAt = 0;
  private waiting: ((report: PlayoutReport | null) => void) | null = null;
  private settling: Promise<void> | null = null;
  private confirmed = false;
  /** The page that began this segment left or was replaced, or part of it went to no page: no one
   * page heard all of it. */
  private split = false;
  /** The segment's audio as it was sent, so that what a hold dropped can be sent again. */
  private sent: Buffer[] = [];
  /** How much of the segment had played before the page last started over, after a hold. */
  private offsetMs = 0;
  /** The page was told to drop what it had not played, and may get it back. `playedMs` is null
   * until the page answers. */
  private held: { playedMs: number | null; released: boolean; estimateMs: number } | null = null;
  /** A hold ended without the answer to its clear, which may still come. */
  private overtaken = false;
  /** Plays a released hold on when the answer to its clear never comes. */
  private unanswered: ReturnType<typeof setTimeout> | undefined;
  /** What paces the reply's words to its audio, stopped while the audio is held. */
  pacing: { pause(): void; resume(): void } | null = null;
  private pacingPaused = false;
  /** The segment is complete, or is being cut. */
  private flushed = false;
  private cleared = false;
  /** What `mark` was given last, and what it was for the segment playing now. */
  private nextMarker: (() => void) | null = null;
  private marker: (() => void) | null = null;
  /** Audio played inside the segment that is not the reply's, at where the page counts it. */
  private asides: { atMs: number; ms: number }[] = [];

  /** Whether the page itself said the last segment played to its end (not the clock's guess). */
  get lastSegmentConfirmed(): boolean {
    return this.confirmed;
  }

  /** `listening`: a page is there to receive what is sent now. */
  constructor(
    private readonly send: Send,
    private readonly listening: () => boolean = () => true,
  ) {
    super(LOCAL_VOICE_OUTPUT_SAMPLE_RATE, undefined, { pause: false });
  }

  override async captureFrame(frame: AudioFrame): Promise<void> {
    if (frame.sampleRate !== LOCAL_VOICE_OUTPUT_SAMPLE_RATE || frame.channels !== 1) {
      // The session resamples to `sampleRate` before it calls this; anything else is a bug
      // upstream, and playing it would be audibly wrong (pitch, speed), so it is refused.
      throw new Error(
        `local voice plays ${LOCAL_VOICE_OUTPUT_SAMPLE_RATE} Hz mono, got ${frame.sampleRate} Hz x${frame.channels}`,
      );
    }
    if (this.settling) await this.settling;
    await super.captureFrame(frame);
    if (this.pushedMs === 0) {
      this.marker = this.nextMarker;
      this.startedAt = Date.now();
      this.onPlaybackStarted(this.startedAt);
    }
    this.pushedMs += (frame.samplesPerChannel / frame.sampleRate) * 1000;
    // Dropped with no page to take it: no page's report can say this segment played to its end.
    if (!this.listening()) this.split = true;
    const { data } = frame;
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    // Copied: a frame's memory may be reused by whoever made it.
    this.sent.push(Buffer.from(bytes));
    if (!this.held) this.send(bytes);
  }

  /**
   * Plays `frames` beside the reply (a waiting line). Between replies they are a segment of their
   * own, which the session never hears of, and the next reply waits until the page played it.
   * Inside a reply's segment they go in where it stands, and the page's count of what it played is
   * corrected for them.
   */
  aside(frames: AudioFrame[]): { done: Promise<void>; cut(): void } | null {
    if (this.settling || this.held || this.cleared || !this.listening()) return null;
    const resampler = frames[0] && new AudioResampler(frames[0].sampleRate, LOCAL_VOICE_OUTPUT_SAMPLE_RATE, 1);
    const resampled = resampler ? [...frames.flatMap((frame) => resampler.push(frame)), ...resampler.flush()] : [];
    const ms = resampled.reduce((sum, frame) => sum + (frame.samplesPerChannel / LOCAL_VOICE_OUTPUT_SAMPLE_RATE) * 1000, 0);
    if (ms === 0) return null;
    const inReply = this.pushedMs > 0;
    if (inReply) this.asides.push({ atMs: this.pushedMs + this.asides.reduce((sum, aside) => sum + aside.ms, 0), ms });
    for (const { data } of resampled) this.send(Buffer.from(Buffer.from(data.buffer, data.byteOffset, data.byteLength)));
    // Part of the reply's segment from here: nothing to wait for, and no way to cut it alone.
    if (inReply) return { done: Promise.resolve(), cut: () => {} };

    this.send({ type: "audio_flush" });
    let open = true;
    const done = new Promise<PlayoutReport | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), ms + PLAYOUT_REPORT_SLACK_MS);
      timer.unref?.();
      this.waiting = (report) => {
        clearTimeout(timer);
        resolve(report);
      };
    }).then(() => {
      open = false;
      this.waiting = null;
      this.settling = null;
    });
    // The reply's first frame waits for this, as it waits for a reply before it.
    this.settling = done;
    return {
      done,
      cut: () => {
        if (open) this.send({ type: "audio_clear" });
      },
    };
  }

  /** `playedMs` of the page's count without the asides that were part of it. */
  private replyOnly(playedMs: number): number {
    return this.asides.reduce((ms, aside) => ms - Math.min(Math.max(0, playedMs - aside.atMs), aside.ms), playedMs);
  }

  /** Sends what says whose audio follows, now and again whenever held audio is sent again. */
  mark(marker: () => void): void {
    this.nextMarker = marker;
    marker();
  }

  /**
   * Stops the page's speaker without ending the segment: `release` plays on from the sample it
   * stopped at. False when there is nothing to hold.
   */
  hold(): boolean {
    if (this.held) {
      this.held.released = false;
      return true;
    }
    if (this.pushedMs === 0 || this.cleared || !this.listening()) return false;
    this.held = { playedMs: null, released: false, estimateMs: Math.min(Date.now() - this.startedAt, this.pushedMs) };
    this.trace?.("playout_hold", { estimateMs: this.held.estimateMs, pushedMs: this.pushedMs, offsetMs: this.offsetMs });
    this.pacingPaused = true;
    this.pacing?.pause();
    this.send({ type: "audio_clear" });
    return true;
  }

  release(): void {
    if (!this.held) return;
    const held = this.held;
    held.released = true;
    this.trace?.("playout_release", { acknowledgedMs: held.playedMs, estimateMs: held.estimateMs });
    if (held.playedMs !== null) return this.playOn(held.playedMs);
    clearTimeout(this.unanswered);
    this.unanswered = setTimeout(() => {
      if (this.held !== held || !held.released || held.playedMs !== null) return;
      this.overtaken = true;
      this.trace?.("playout_ack_timeout", { estimateMs: held.estimateMs });
      this.playOn(held.estimateMs);
    }, HOLD_ANSWER_MS);
    this.unanswered.unref?.();
  }

  private resumePacing(): void {
    if (!this.pacingPaused) return;
    this.pacingPaused = false;
    this.pacing?.resume();
  }

  private playOn(playedMs: number): void {
    this.trace?.("playout_resume", { playedMs, pushedMs: this.pushedMs });
    clearTimeout(this.unanswered);
    this.held = null;
    this.offsetMs = playedMs;
    this.asides = [];
    this.resumePacing();
    const audio = Buffer.concat(this.sent);
    // 16-bit mono.
    const rest = audio.subarray(Math.min(audio.length, Math.round((playedMs * LOCAL_VOICE_OUTPUT_SAMPLE_RATE) / 1000) * 2));
    this.marker?.();
    const chunk = (LOCAL_VOICE_OUTPUT_SAMPLE_RATE / 50) * 2;
    // With nothing left the page would have no segment open, and would answer neither the
    // flush nor a clear: a moment of silence, not counted as played, opens one.
    if (rest.length === 0) {
      this.offsetMs -= SILENCE_MS;
      this.send(Buffer.alloc(chunk));
    }
    for (let at = 0; at < rest.length; at += chunk) this.send(rest.subarray(at, at + chunk));
    if (this.flushed) this.send({ type: "audio_flush" });
  }

  override flush(): void {
    super.flush();
    // Nothing played, or a clear already settles this segment.
    if (this.pushedMs === 0 || this.settling) return;
    this.flushed = true;
    if (!this.held) this.send({ type: "audio_flush" });
    this.settle(this.pushedMs + PLAYOUT_REPORT_SLACK_MS);
  }

  clearBuffer(): void {
    if (this.pushedMs === 0) return;
    this.cleared = true;
    const held = this.held;
    this.held = null;
    // A held segment's clear is already on its way, or answered.
    if (!held) this.send({ type: "audio_clear" });
    // An open segment the page has not been told to finish yet is settled by this clear.
    if (!this.settling) this.settle(PLAYOUT_REPORT_SLACK_MS);
    if (held && held.playedMs !== null) this.deliver({ type: "playout_cleared", playedMs: held.playedMs });
  }

  /** The page's answer to the flush or clear of the current segment. */
  report(message: PlayoutReport): void {
    this.trace?.("playout_ack", { kind: message.type, playedMs: message.playedMs, offsetMs: this.offsetMs, held: this.held !== null });
    // A clear nobody is waiting for: a relay's answer to a hold that the segment's end overtook.
    // The page sends none, so nothing here may count on it.
    if (message.type === "playout_cleared" && this.overtaken && !this.held && !this.cleared) {
      this.overtaken = false;
      return;
    }
    const total = { ...message, playedMs: this.replyOnly(this.offsetMs + message.playedMs) };
    if (this.held && this.held.playedMs === null) {
      if (total.type === "playout_cleared") {
        this.held.playedMs = total.playedMs;
        if (this.held.released) this.playOn(total.playedMs);
        return;
      }
      // It played to its end before the clear reached it.
      this.held = null;
      this.overtaken = true;
    }
    this.deliver(total);
  }

  private deliver(message: PlayoutReport): void {
    const waiting = this.waiting;
    if (!waiting) {
      logError("voice", `local call: the page reported ${message.type} for no segment; ignored`);
      return;
    }
    this.waiting = null;
    waiting(message);
  }

  /** The page is gone, or another took its place: whatever is playing stopped where the clock says
   * it was. A segment already begun went partly to it, so no later page's report can say it played
   * to its end. */
  pageLeft(): void {
    if (this.pushedMs > 0) this.split = true;
    this.held = null;
    this.overtaken = false;
    this.resumePacing();
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.(null);
  }

  private settle(timeoutMs: number): void {
    const pushedMs = this.pushedMs;
    const startedAt = this.startedAt;
    this.settling = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const report = await new Promise<PlayoutReport | null | "timeout">((resolve) => {
        this.waiting = resolve;
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      });
      clearTimeout(timer);
      this.waiting = null;
      let playedMs: number;
      let interrupted: boolean;
      if (report === "timeout" || report === null) {
        // No figure from the page: the clock's estimate, said out loud. The transcript cut may
        // then be off by however far playback lagged behind the push.
        playedMs = Math.min(Math.max(0, Date.now() - startedAt), pushedMs);
        interrupted = playedMs < pushedMs;
        logError(
          "voice",
          `local call: ${report === null ? "the page left" : `no playout report within ${timeoutMs} ms`}; ` +
            `assuming ${Math.round(playedMs)} of ${Math.round(pushedMs)} ms played`,
        );
      } else {
        playedMs = Math.min(report.playedMs, pushedMs);
        interrupted = report.type === "playout_cleared";
      }
      this.pushedMs = 0;
      this.asides = [];
      this.sent = [];
      this.offsetMs = 0;
      this.flushed = false;
      this.cleared = false;
      this.held = null;
      this.settling = null;
      this.confirmed = !this.split && report !== "timeout" && report !== null && report.type === "playout_done";
      this.split = false;
      clearTimeout(this.unanswered);
      this.onPlaybackFinished({ playbackPosition: playedMs / 1000, interrupted });
      // After, so that no word is paced out between the cut and the transcript being read.
      this.resumePacing();
    })();
  }
}

/** The reply's paced words, sent to the page. */
function pageTranscriptSink(send: Send): TranscriptSink {
  return {
    captureText: async (text) => send({ type: "agent_text", text: typeof text === "string" ? text : text.text }),
    flush: () => send({ type: "agent_text_end" }),
    onAttached: () => undefined,
    onDetached: () => undefined,
  };
}

/** The agent's own track on a local call: the page's speaker, as the voice plays on it, resampled
 * to the rate the page plays. It has played only when the page says it played to its end: a
 * clear, a page that left or a report that never came is not a playout. */
function pageTrack(output: PageAudioOutput): TransferAudioSink {
  let resampler: AudioResampler | undefined;
  const push = async (frames: AudioFrame[]) => {
    for (const frame of frames) await output.captureFrame(frame);
  };
  return {
    captureFrame: async (frame) => {
      if (frame.sampleRate === LOCAL_VOICE_OUTPUT_SAMPLE_RATE && frame.channels === 1) return output.captureFrame(frame);
      resampler ??= new AudioResampler(frame.sampleRate, LOCAL_VOICE_OUTPUT_SAMPLE_RATE, 1);
      await push(resampler.push(frame));
    },
    waitForPlayout: async () => {
      if (resampler) await push(resampler.flush());
      output.flush();
      const finished = await output.waitForPlayout();
      return finished !== undefined && !finished.interrupted && output.lastSegmentConfirmed;
    },
    clearQueue: () => output.clearBuffer(),
    close: async () => {},
  };
}

/** One local call: its room, and the socket the page attaches to it. */
export type LocalVoiceCall = {
  readonly id: string;
  /** Proves the socket that attaches is the page this call was started for. */
  readonly token: string;
  readonly room: VoiceCallRoom;
  /** The page's socket for this call. A second one replaces the first. */
  attach(socket: WebSocket): void;
};

export function createLocalVoiceCall(id = `local-${randomUUID().slice(0, 8)}`): LocalVoiceCall {
  const token = randomUUID();
  let socket: WebSocket | null = null;
  const joined = new Set<(participant: CallParticipant | undefined) => void>();
  const left = new Set<(participant: CallParticipant | undefined) => void>();
  const lost = new Set<(reason: string) => void>();
  let input: PageAudioInput | null = null;
  let output: PageAudioOutput | null = null;
  let guardTrace: GuardTrace | undefined;
  let synchronizer: Promise<Synchronizer> | null = null;
  let disconnected = false;

  const listening = () => socket !== null && socket.readyState === socket.OPEN;
  const send: Send = (message) => {
    const target = socket;
    if (!target || !listening()) return; // no page: nobody to hear it
    if (Buffer.isBuffer(message)) target.send(message, { binary: true });
    else target.send(JSON.stringify(message));
  };

  const onMessage = (data: RawData, isBinary: boolean) => {
    try {
      if (isBinary) {
        input?.push(Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]));
        return;
      }
      const message = parseLocalVoiceClientMessage(data.toString());
      if (!output) throw new Error(`the page reported ${message.type} before the session started`);
      output.report(message);
    } catch (error) {
      // KEEP-JUSTIFIED: one malformed frame from the page must not end the call; it is
      // logged with its cause, and the next frame is read as usual.
      logError("voice", `local call ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const room: VoiceCallRoom = {
    name: id,
    setGuardTrace: (trace) => { guardTrace = trace; if (output) output.trace = trace; },
    filterMicrophone: (filter) => {
      if (input) input.filter = filter;
    },
    holdReply: () => output?.hold() ?? false,
    releaseReply: () => output?.release(),
    playAside: (frames) => output?.aside(frames) ?? null,
    participants: () => (socket ? [PAGE_PARTICIPANT] : []),
    onParticipantConnected: (listener) => void joined.add(listener),
    onParticipantDisconnected: (listener) => void left.add(listener),
    onDisconnected: (listener) => void lost.add(listener),
    startSession: async ({ session, agent }) => {
      if (disconnected) throw new Error("the local call has ended");
      input = new PageAudioInput();
      output = new PageAudioOutput(send, listening);
      output.trace = guardTrace;
      synchronizer = createSynchronizer(output, pageTranscriptSink(send));
      const sync = await synchronizer;
      if (disconnected) throw new Error("the local call has ended");
      output.pacing = sync.audioOutput;
      session.input.audio = input;
      session.output.audio = sync.audioOutput;
      session.output.transcription = sync.textOutput;
      // What the caller is saying, as RoomIO publishes it: one segment per final.
      let segment = 0;
      session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (event) => {
        send({ type: "caller_text", id: `${id}-${segment}`, text: event.transcript, final: event.isFinal });
        if (event.isFinal) segment += 1;
      });
      session.on(voice.AgentSessionEventTypes.AgentStateChanged, (event) => {
        send({ type: "agent_state", state: event.newState });
      });
      await session.start({ agent });
    },
    // A local call has no phone line to transfer: the agent's own track carries only what it says
    // outside the voice's speech (the line a failed speech-to-speech call ends on), to the page.
    publishTransferTrack: async () => {
      if (disconnected) throw new Error("the local call has ended");
      output ??= new PageAudioOutput(send, listening);
      output.trace = guardTrace;
      return pageTrack(output);
    },
    disconnect: async () => {
      if (disconnected) return;
      disconnected = true;
      const closing = socket;
      socket = null;
      output?.pageLeft();
      await input?.close();
      closing?.close(1000, "call ended");
      try {
        // startSession reports initialization errors. Only a created synchronizer needs closing.
        const sync = await synchronizer?.catch(() => null);
        await sync?.close();
      } finally {
        for (const listener of lost) listener("call ended");
      }
    },
  };

  return {
    id,
    token,
    room,
    attach: (next) => {
      if (disconnected) {
        next.close(4410, "this call has ended");
        return;
      }
      const previous = socket;
      socket = next;
      if (previous) {
        previous.off("message", onMessage);
        previous.close(4409, "another page took this call");
        output?.pageLeft();
      }
      next.on("message", onMessage);
      next.on("close", () => {
        if (socket !== next) return;
        socket = null;
        output?.pageLeft();
        logInfo("voice", `local call ${id}: the page left`);
        for (const listener of left) listener(PAGE_PARTICIPANT);
      });
      logInfo("voice", `local call ${id}: the page joined`);
      if (!previous) for (const listener of joined) listener(PAGE_PARTICIPANT);
    },
  };
}

/** The local calls this server runs, by id, for the socket that comes to attach to one. */
export class LocalVoiceCalls {
  private readonly calls = new Map<string, LocalVoiceCall>();

  open(): LocalVoiceCall {
    const call = createLocalVoiceCall();
    this.calls.set(call.id, call);
    return call;
  }

  close(id: string): void {
    this.calls.delete(id);
  }

  /** Hand an upgrade on the local voice path to its call, or refuse it with a status. */
  upgrade(wss: WebSocketServer, request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = parseUrlOrNull(request.url, "http://localhost");
    if (url === null) {
      socket.end("HTTP/1.1 400 Bad Request\r\ncontent-type: text/plain\r\n\r\nBad request.\n");
      return;
    }
    const call = this.calls.get(url.searchParams.get("call") ?? "");
    if (!call || url.searchParams.get("token") !== call.token) {
      socket.end("HTTP/1.1 404 Not Found\r\ncontent-type: text/plain\r\n\r\nNo such local call.\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => call.attach(ws));
  }
}
