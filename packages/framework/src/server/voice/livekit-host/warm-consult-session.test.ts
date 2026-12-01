import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { initializeLogger, stt, tts, VAD, VADEventType, VADStream, type VADEvent } from "@livekit/agents";
import { AudioFrame, ParticipantKind } from "@livekit/rtc-node";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConsultLeg, ConsultTargetEvent } from "../../../blocks/transfer-call/warm.js";
import { RELAY_CALLER_SAMPLE_RATE, RELAY_STREAM, RELAY_VOICE_SAMPLE_RATE } from "../../../relay-wire.js";
import type { VoiceProviders } from "../providers.js";
import { openRelayCall } from "../relay-host/relay-call-room.js";
import { startConsultLeg } from "./warm-consult.js";

/**
 * The consultation leg on LiveKit's real `AgentSession`, over the media relay's wire: the leg's
 * other tests hand it a fake session, so only this one shows what the real one does with a
 * line, a reply and a person who speaks over the agent. Speech is scripted: the relay end sends
 * loud or silent PCM, the voice activity detector reads loudness, and the transcript is injected
 * into LiveKit's own `FakeSTT`. Everything runs on real time: about a second a test.
 */

const PHONE = { identity: "phone", kind: ParticipantKind.SIP, attributes: { "sip.phoneNumber": "+4900" } };
const FRAME_MS = 20;

/** A relay on a real loopback socket. */
class FakeRelay {
  readonly received: Array<Record<string, unknown>> = [];
  /** How many voice frames the agent has sent. */
  voiceFrames = 0;
  socket: WebSocket | null = null;
  private readonly waiters: Array<() => void> = [];
  private readonly server = createServer();
  private readonly wss = new WebSocketServer({ server: this.server });

  constructor() {
    this.wss.on("connection", (socket) => {
      this.socket = socket;
      socket.on("message", (data: RawData, isBinary: boolean) => {
        if (isBinary) this.voiceFrames += 1;
        else this.received.push(JSON.parse(data.toString()) as Record<string, unknown>);
        for (const wake of this.waiters.splice(0)) wake();
      });
      this.say({ type: "joined", room: "consult-t-1", participants: [] });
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
      await new Promise((resolve) => setTimeout(resolve, FRAME_MS));
    }
  }
  async close(): Promise<void> {
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

/** Speech is whatever is loud; it ends after 100 ms of quiet. */
class LoudnessVAD extends VAD {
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

/** Every line is `ms` of silence, synthesized at once. */
class SilentTTS extends tts.TTS {
  label = "test.SilentTTS";
  ms = 200;
  constructor() {
    super(RELAY_VOICE_SAMPLE_RATE, 1, { streaming: false });
  }
  synthesize(text: string): tts.ChunkedStream {
    return new SilentLine(text, this, this.ms);
  }
  stream(): tts.SynthesizeStream {
    throw new Error("SilentTTS does not stream");
  }
}

class SilentLine extends tts.ChunkedStream {
  label = "test.SilentLine";
  constructor(
    text: string,
    silent: SilentTTS,
    private readonly ms: number,
  ) {
    super(text, silent);
  }
  protected async run(): Promise<void> {
    const samples = (RELAY_VOICE_SAMPLE_RATE * FRAME_MS) / 1000;
    const frames = this.ms / FRAME_MS;
    for (let index = 0; index < frames; index += 1) {
      this.queue.put({
        requestId: "request",
        segmentId: "segment",
        frame: new AudioFrame(new Int16Array(samples), RELAY_VOICE_SAMPLE_RATE, 1, samples),
        final: index === frames - 1,
      });
    }
  }
}

// LiveKit's real session runs in this file. A promise rejected without a reason fails the whole
// run without naming a test file, so one from this file's worker says where it came from.
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[warm-consult-session.test] unhandled rejection: ${String(reason)}\n`);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a consultation on the real voice session, over the media relay", () => {
  let relay: FakeRelay;
  let leg: ConsultLeg | null = null;
  let heard: FakeTranscripts;
  let voice: SilentTTS;
  const events: ConsultTargetEvent[] = [];

  /** The transcripts the test injects, into whichever stream the session opened. */
  type FakeTranscripts = { final(text: string): Promise<void> };

  beforeAll(() => initializeLogger({ pretty: false, level: "silent" }));
  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    relay = new FakeRelay();
    events.length = 0;
    const fake = new stt.testing.FakeSTT();
    const stream = fake.streamCh.next();
    heard = { final: async (text) => (await stream).value.sendFakeTranscript(text, true) };
    voice = new SilentTTS();
    const { room } = await openRelayCall(await relay.listen(), "secret-token");
    leg = await startConsultLeg({
      room,
      providers: { stt: fake, tts: voice } as unknown as VoiceProviders,
      vad: new LoudnessVAD(),
      env: { VOICE_ENDPOINTING_MIN_MS: "40", VOICE_ENDPOINTING_MAX_MS: "200" },
      log: () => undefined,
    });
    leg.onTarget((event) => events.push(event));
    relay.say({ type: "participant_connected", participant: PHONE });
    await vi.waitFor(() => expect(events).toEqual([{ type: "joined" }]));
    await relay.until("listen");
  });
  afterEach(async () => {
    await leg?.close();
    leg = null;
    await relay.close();
    vi.restoreAllMocks();
  });

  /** The person says `text`: speech, its transcript, then quiet. */
  const personSays = async (text: string) => {
    await relay.audio(160, true);
    await heard.final(text);
    await relay.audio(200, false);
  };

  it("says a line until the relay reports it played", async () => {
    let done = false;
    const said = leg!.say("Can you take the call now?").then(() => (done = true));
    await relay.until("audio_flush");
    expect(relay.voiceFrames).toBe(voice.ms / FRAME_MS);
    await sleep(100);
    expect(done).toBe(false);
    relay.say({ type: "playout_done", playedMs: voice.ms });
    await said;
  });

  it("hands on what the person said and when they began to say it, and never answers it on its own", async () => {
    const before = Date.now();
    await personSays("Yes, put them through.");
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: "turn", text: "Yes, put them through." }));
    // The start of their speech comes with the turn: a transfer tells words begun over its
    // question from an answer to it by this.
    const turn = events.at(-1) as { beganAt?: number };
    expect(turn.beganAt).toBeGreaterThanOrEqual(before);
    expect(turn.beganAt).toBeLessThanOrEqual(Date.now());
    // No reply of its own: it never starts on one (which would show as "thinking"), and
    // nothing is synthesized unless the transfer says a line.
    await sleep(300);
    const states = relay.received.filter((message) => message.type === "agent_state").map((message) => message.state);
    expect(states).not.toContain("thinking");
    expect(relay.voiceFrames).toBe(0);
    expect(events.map((event) => event.type)).toEqual(["joined", "turn"]);
  });

  it("stops a line the person speaks over, and still hears them", async () => {
    voice.ms = 2_000;
    let endedAt = 0;
    const said = leg!
      .say("I have a caller with a question about an order, can you take the call now?")
      .then(() => (endedAt = Date.now()));
    await relay.until("audio_flush");
    const spoken = personSays("Yes, sure.");
    await relay.until("audio_clear");
    relay.say({ type: "playout_cleared", playedMs: 300 });
    // No `playout_done` is ever sent, so only the interruption can finish the line.
    await said;
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: "turn", text: "Yes, sure." }));
    // Their turn names a start before the line they spoke over had ended.
    expect((events.at(-1) as { beganAt?: number }).beganAt).toBeLessThan(endedAt);
    // Nothing of this test is still sending audio when the leg closes.
    await spoken;
  });
});
