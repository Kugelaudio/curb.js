import process from "node:process";
import * as silero from "@livekit/agents-plugin-silero";
import { initializeLogger } from "@livekit/agents";
import { AudioFrame, AudioResampler } from "@livekit/rtc-node";
import { expect, it } from "vitest";

// The compiled packages a call needs, loaded for the system the test runs on. A package without a
// binary for it installs without an error and fails only here, or on somebody's first call.
it(`loads the voice detector and LiveKit's native library on ${process.platform}-${process.arch}`, async () => {
  initializeLogger({ pretty: false, level: "silent" });
  await expect(silero.VAD.load()).resolves.toBeInstanceOf(silero.VAD);

  const resampler = new AudioResampler(48_000, 16_000);
  const frames = [...resampler.push(new AudioFrame(new Int16Array(4_800), 48_000, 1, 4_800)), ...resampler.flush()];
  expect(frames.length).toBeGreaterThan(0);
  expect(frames.every((frame) => frame.sampleRate === 16_000)).toBe(true);
  resampler.close();
}, 30_000);
