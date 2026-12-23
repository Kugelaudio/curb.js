import { initializeLogger, stt } from "@livekit/agents";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
 * into LiveKit's own `FakeSTT`.
 */

// LiveKit's real session runs in this file. A promise rejected without a reason fails the whole
// run without naming a test file, so one from this file's worker says where it came from.
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[warm-consult-session.test] unhandled rejection: ${String(reason)}\n`);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = <T,>(fn: () => T | Promise<T>) => vi.waitFor(fn, { interval: 5 });

describe("a consultation on the real voice session, over the media relay", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(() => {
    initializeLogger({ pretty: false, level: "silent" });
    logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterAll(() => {
    logSpy?.mockRestore();
    errorSpy?.mockRestore();
  });

  async function setupConsult() {
    const relay = new FakeRelay();
    const events: ConsultTargetEvent[] = [];
    const fake = new stt.testing.FakeSTT();
    const stream = fake.streamCh.next();
    const heard = { final: async (text: string) => (await stream).value.sendFakeTranscript(text, true) };
    const voice = new SilentTTS();
    const { room } = await openRelayCall(await relay.listen(), "secret-token");
    const leg: ConsultLeg = await startConsultLeg({
      room,
      providers: { stt: fake, tts: voice } as unknown as VoiceProviders,
      vad: new LoudnessVAD(),
      env: { VOICE_ENDPOINTING_MIN_MS: "20", VOICE_ENDPOINTING_MAX_MS: "100" },
      log: () => undefined,
    });
    leg.onTarget((event) => events.push(event));
    relay.say({ type: "participant_connected", participant: PHONE });
    await waitFor(() => expect(events).toEqual([{ type: "joined" }]));
    await relay.until("listen");
    const personSays = async (text: string) => {
      await relay.audio(160, true);
      await heard.final(text);
      await relay.audio(200, false);
    };
    const cleanup = async () => {
      await leg.close();
      await relay.close();
    };
    return { relay, leg, voice, events, personSays, cleanup };
  }

  it.concurrent("says a line until the relay reports it played", async () => {
    const ctx = await setupConsult();
    try {
      let done = false;
      const said = ctx.leg.say("Can you take the call now?").then(() => (done = true));
      await ctx.relay.until("audio_flush");
      expect(ctx.relay.voiceFrames).toBe(ctx.voice.ms / FRAME_MS);
      await sleep(50);
      expect(done).toBe(false);
      ctx.relay.say({ type: "playout_done", playedMs: ctx.voice.ms });
      await said;
    } finally {
      await ctx.cleanup();
    }
  });

  it.concurrent("hands on what the person said and when they began to say it, and never answers it on its own", async () => {
    const ctx = await setupConsult();
    try {
      const before = Date.now();
      await ctx.personSays("Yes, put them through.");
      await waitFor(() => expect(ctx.events.at(-1)).toMatchObject({ type: "turn", text: "Yes, put them through." }));
      // The start of their speech comes with the turn: a transfer tells words begun over its
      // question from an answer to it by this.
      const turn = ctx.events.at(-1) as { beganAt?: number };
      // LiveKit dates the start back by the speech the detector had heard when it reported it:
      // here the first frame, which began as it was sent.
      expect(turn.beganAt).toBeGreaterThanOrEqual(before - FRAME_MS);
      expect(turn.beganAt).toBeLessThanOrEqual(Date.now());
      // No reply of its own: it never starts on one (which would show as "thinking"), and
      // nothing is synthesized unless the transfer says a line.
      await sleep(120);
      const states = ctx.relay.received.filter((message) => message.type === "agent_state").map((message) => message.state);
      expect(states).not.toContain("thinking");
      expect(ctx.relay.voiceFrames).toBe(0);
      expect(ctx.events.map((event) => event.type)).toEqual(["joined", "turn"]);
    } finally {
      await ctx.cleanup();
    }
  });

  it.concurrent("stops a line the person speaks over, and still hears them", async () => {
    const ctx = await setupConsult();
    try {
      ctx.voice.ms = 2_000;
      let endedAt = 0;
      const said = ctx.leg
        .say("I have a caller with a question about an order, can you take the call now?")
        .then(() => (endedAt = Date.now()));
      await ctx.relay.until("audio_flush");
      const spoken = ctx.personSays("Yes, sure.");
      await ctx.relay.until("audio_clear");
      ctx.relay.say({ type: "playout_cleared", playedMs: 300 });
      // No `playout_done` is ever sent, so only the interruption can finish the line.
      await said;
      await waitFor(() => expect(ctx.events.at(-1)).toMatchObject({ type: "turn", text: "Yes, sure." }));
      // Their turn names a start before the line they spoke over had ended.
      expect((ctx.events.at(-1) as { beganAt?: number }).beganAt).toBeLessThan(endedAt);
      // Nothing of this test is still sending audio when the leg closes.
      await spoken;
    } finally {
      await ctx.cleanup();
    }
  });
});
