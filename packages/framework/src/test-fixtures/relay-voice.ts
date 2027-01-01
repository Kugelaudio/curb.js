import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tts, VAD, VADEventType, VADStream, type VADEvent } from "@livekit/agents";
import { AudioFrame, ParticipantKind } from "@livekit/rtc-node";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { RELAY_CALLER_SAMPLE_RATE, RELAY_STREAM, RELAY_VOICE_SAMPLE_RATE } from "../relay-wire.js";

/**
 * What a test needs to run LiveKit's real `AgentSession` over the media relay's wire, with
 * scripted speech: a relay on a loopback socket, a voice activity detector that reads loudness,
 * and a voice that is silence of a known length. The relay end sends loud or silent PCM, the
 * transcript is injected into LiveKit's own `FakeSTT`, and everything runs on real time.
 */

export const PHONE = { identity: "phone", kind: ParticipantKind.SIP, attributes: { "sip.phoneNumber": "+4900" } };
export const BROWSER = { identity: "browser", kind: ParticipantKind.STANDARD, attributes: {} };
export const FRAME_MS = 20;

/** Where LiveKit keeps a frame's word timing (`USERDATA_TIMED_TRANSCRIPT`, which it does not export). */
const TIMED_TRANSCRIPT = "lk.timed_transcripts";

/** A relay on a real loopback socket. */
export class FakeRelay {
  readonly received: Array<Record<string, unknown>> = [];
  /** When each of `received` arrived, on `performance.now()`. */
  readonly receivedAt: number[] = [];
  /** What the agent sent, in order: each message's type, and `voice` for a run of voice frames. */
  readonly sequence: string[] = [];
  /** How many voice frames the agent has sent. */
  voiceFrames = 0;
  socket: WebSocket | null = null;
  /** Whether the agent's connection to this relay is open. */
  connected = false;
  private readonly waiters: Array<() => void> = [];
  private readonly server = createServer();
  private readonly wss = new WebSocketServer({ server: this.server });

  /** `features`: what this relay says it understands when it joins; `agentAudioTrackSid`: the
   * track it says it publishes the agent's voice on. */
  constructor(features?: string[], agentAudioTrackSid?: string) {
    this.wss.on("connection", (socket) => {
      this.socket = socket;
      this.connected = true;
      socket.on("close", () => (this.connected = false));
      socket.on("message", (data: RawData, isBinary: boolean) => {
        if (isBinary) {
          this.voiceFrames += 1;
          if (this.sequence.at(-1) !== "voice") this.sequence.push("voice");
        } else {
          const message = JSON.parse(data.toString()) as Record<string, unknown>;
          this.received.push(message);
          this.receivedAt.push(performance.now());
          this.sequence.push(String(message.type));
        }
        for (const wake of this.waiters.splice(0)) wake();
      });
      this.say({
        type: "joined",
        room: "consult-t-1",
        participants: [],
        ...(features ? { features } : {}),
        ...(agentAudioTrackSid === undefined ? {} : { agentAudioTrackSid }),
      });
    });
  }
  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return `curb-relay+ws://127.0.0.1:${(this.server.address() as AddressInfo).port}/calls/consult`;
  }
  say(message: Record<string, unknown>): void {
    this.socket?.send(JSON.stringify(message));
  }
  /** How many messages of `type` the agent has sent. */
  count(type: string): number {
    return this.received.filter((message) => message.type === type).length;
  }
  /** Wait until the agent has sent `count` messages of `type`. */
  async until(type: string, count = 1): Promise<void> {
    while (this.count(type) < count) await new Promise<void>((resolve) => this.waiters.push(resolve));
  }
  /** The person's phone, for `ms`: loud is speech to the detector below, quiet is silence. */
  async audio(ms: number, loud: boolean): Promise<void> {
    const samples = new Int16Array((RELAY_CALLER_SAMPLE_RATE * FRAME_MS) / 1000).fill(loud ? 8000 : 0);
    const frame = Buffer.concat([Buffer.of(RELAY_STREAM.main), Buffer.from(samples.buffer)]);
    for (let sent = 0; sent < ms; sent += FRAME_MS) {
      this.socket?.send(frame, { binary: true });
      await new Promise((resolve) => setTimeout(resolve, 4));
    }
  }
  /** The caller's microphone at `RELAY_CALLER_SAMPLE_RATE`, as fast as it is spoken. */
  async microphone(samples: Int16Array): Promise<void> {
    const size = (RELAY_CALLER_SAMPLE_RATE * FRAME_MS) / 1000;
    const startedAt = performance.now();
    for (let frame = 0; frame * size < samples.length; frame += 1) {
      const data = samples.slice(frame * size, (frame + 1) * size);
      this.socket?.send(Buffer.concat([Buffer.of(RELAY_STREAM.main), Buffer.from(data.buffer)]), { binary: true });
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, startedAt + (frame + 1) * FRAME_MS - performance.now())));
    }
  }
  async close(): Promise<void> {
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

/** Speech is whatever is loud; it ends after 100 ms of quiet. */
export class LoudnessVAD extends VAD {
  label = "test.LoudnessVAD";
  constructor() {
    super({ updateInterval: FRAME_MS });
  }
  stream(): VADStream {
    return new LoudnessVADStream(this);
  }
}

class LoudnessVADStream extends VADStream {
  constructor(vad: VAD) {
    super(vad);
    void this.run();
  }
  private async run(): Promise<void> {
    let speaking = false;
    let speechMs = 0;
    let silenceMs = 0;
    let samplesIndex = 0;
    for (;;) {
      const { done, value: frame } = await this.inputReader.read();
      if (done) return;
      if (!(frame instanceof AudioFrame)) continue;
      const ms = (frame.samplesPerChannel / frame.sampleRate) * 1000;
      samplesIndex += frame.samplesPerChannel;
      const loud = frame.data.some((sample) => Math.abs(sample) > 1000);
      if (loud) {
        speechMs += ms;
        silenceMs = 0;
      } else silenceMs += ms;
      const starts = loud && !speaking;
      const ends = !loud && speaking && silenceMs >= 100;
      if (starts) speaking = true;
      if (ends) speaking = false;
      const event = (type: VADEventType): VADEvent => ({
        type,
        samplesIndex,
        timestamp: Date.now(),
        speechDuration: speechMs,
        silenceDuration: silenceMs,
        frames: [frame],
        probability: loud ? 1 : 0,
        inferenceDuration: 0,
        speaking,
        rawAccumulatedSilence: silenceMs,
        rawAccumulatedSpeech: speechMs,
      });
      if (starts) this.sendVADEvent(event(VADEventType.START_OF_SPEECH));
      this.sendVADEvent(event(VADEventType.INFERENCE_DONE));
      if (ends) {
        this.sendVADEvent(event(VADEventType.END_OF_SPEECH));
        speechMs = 0;
      }
    }
  }
}

/** Every line is `ms` of silence, or of `audio` when there is some, synthesized at once. */
export class SilentTTS extends tts.TTS {
  label = "test.SilentTTS";
  ms = 200;
  /** At `RELAY_VOICE_SAMPLE_RATE`. */
  audio: Int16Array | null = null;
  /** While set, a line synthesized now makes no audio until this resolves. */
  hold: Promise<void> | null = null;
  constructor() {
    super(RELAY_VOICE_SAMPLE_RATE, 1, { streaming: false });
  }
  synthesize(text: string): tts.ChunkedStream {
    return new SilentLine(text, this, this.ms, this.audio);
  }
  stream(): tts.SynthesizeStream {
    throw new Error("SilentTTS does not stream");
  }
}

/**
 * Streams `line` as Kugel TTS does within a sentence: its audio plays, and the timing of its words
 * (which comes only after all of the sentence's audio) has not arrived.
 */
export class UntimedTTS extends tts.StreamAdapter {
  override stream(...args: Parameters<tts.StreamAdapter["stream"]>): ReturnType<tts.StreamAdapter["stream"]> {
    const stream = super.stream(...args);
    const next = stream.next.bind(stream);
    stream.next = async () => {
      const result = await next();
      if (!result.done && typeof result.value !== "symbol") {
        result.value.timedTranscripts = undefined;
        delete result.value.frame.userdata[TIMED_TRANSCRIPT];
      }
      return result;
    };
    return stream;
  }
}

class SilentLine extends tts.ChunkedStream {
  label = "test.SilentLine";
  constructor(
    text: string,
    silent: SilentTTS,
    private readonly ms: number,
    private readonly audio: Int16Array | null,
  ) {
    super(text, silent);
    this.hold = silent.hold;
  }
  private readonly hold: Promise<void> | null;
  protected async run(): Promise<void> {
    await this.hold;
    const samples = (RELAY_VOICE_SAMPLE_RATE * FRAME_MS) / 1000;
    const frames = this.ms / FRAME_MS;
    for (let index = 0; index < frames; index += 1) {
      this.queue.put({
        requestId: "request",
        segmentId: "segment",
        frame: new AudioFrame(this.audio?.slice(index * samples, (index + 1) * samples) ?? new Int16Array(samples), RELAY_VOICE_SAMPLE_RATE, 1, samples),
        final: index === frames - 1,
      });
    }
  }
}
