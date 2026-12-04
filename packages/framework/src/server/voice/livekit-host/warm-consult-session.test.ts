import { initializeLogger, stt } from "@livekit/agents";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConsultLeg, ConsultTargetEvent } from "../../../blocks/transfer-call/warm.js";
import { FakeRelay, FRAME_MS, LoudnessVAD, PHONE, SilentTTS } from "../../../test-fixtures/relay-voice.js";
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
