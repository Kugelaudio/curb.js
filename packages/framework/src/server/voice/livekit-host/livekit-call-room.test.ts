import { initializeLogger, voice } from "@livekit/agents";
import { AudioFrame, AudioSource, TrackPublishOptions, type Room } from "@livekit/rtc-node";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { livekitCallRoom } from "./livekit-call-room.js";

/** `playAside` writes into LiveKit's own audio output, which agents-js keeps private: these run on
 * the real class, so an upgrade that renames what it reads fails here. */

beforeAll(() => initializeLogger({ pretty: false, level: "silent" }));

/** `ms` of audio at the rate Kugel TTS speaks. */
const speech = (ms: number) =>
  Array.from({ length: ms / 10 }, () => new AudioFrame(new Int16Array(240).fill(1000), 24000, 1, 240));

async function setup({ subscribed = true } = {}) {
  const room = { on: () => room, once: () => room, off: () => room };
  const output = new voice.ParticipantAudioOutput(room as unknown as Room, {
    sampleRate: 48000,
    numChannels: 1,
    queueSizeMs: 200,
    trackPublishOptions: new TrackPublishOptions(),
  });
  const source = (output as unknown as { audioSource: AudioSource }).audioSource;
  const captured = vi.spyOn(source, "captureFrame");
  const cleared = vi.spyOn(source, "clearQueue");
  const call = livekitCallRoom(room as unknown as Room, "call-1");
  const session = { _roomIO: { participantAudioOutput: output }, start: async () => {} };
  await call.startSession({ session: session as unknown as voice.AgentSession, agent: {} as voice.Agent, onTypedText: async () => {} });
  if (subscribed) (output as unknown as { startedFuture: { resolve(): void } }).startedFuture.resolve();
  const samples = () => captured.mock.calls.reduce((sum, [frame]) => sum + frame.samplesPerChannel, 0);
  return { call, output, captured, cleared, samples };
}

describe("a waiting line in a LiveKit room", () => {
  it("plays on the agent's voice track at its rate, and LiveKit counts none of it", async () => {
    const { call, output, captured, samples } = await setup();
    const started = vi.fn();
    output.on(voice.AudioOutput.EVENT_PLAYBACK_STARTED, started);

    await call.playAside!(speech(100))!.done;

    expect(captured.mock.calls.every(([frame]) => frame.sampleRate === 48000)).toBe(true);
    // The resampler may hold back a few samples of the 4800.
    expect(samples()).toBeGreaterThan(4500);
    expect(started).not.toHaveBeenCalled();
  });

  it("stops at once when cut, and sends no more of it", async () => {
    const { call, captured, cleared } = await setup();
    const aside = call.playAside!(speech(3000));
    await vi.waitFor(() => expect(captured).toHaveBeenCalled());

    aside!.cut();
    await aside!.done;

    expect(cleared).toHaveBeenCalled();
    expect(captured.mock.calls.length).toBeLessThan(150);
  });

  it("plays nothing before the caller's side has subscribed", async () => {
    const { call, captured } = await setup({ subscribed: false });

    expect(call.playAside!(speech(100))).toBeNull();
    expect(captured).not.toHaveBeenCalled();
  });
});
