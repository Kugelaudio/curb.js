import { describe, expect, it } from "vitest";
import { PlaybackReference } from "./playback-reference.js";

const FRAME_MS = 20;
const DELAY_MS = 80;

/** `ms` of speech-like sound at 16 kHz: a gliding pitch with harmonics and breath, in syllables. */
function voice(seed: number, ms: number, loudness: number): Float64Array {
  let state = seed;
  const random = () => (state = (state * 16807) % 2147483647) / 2147483647;
  const out = new Float64Array(ms * 16);
  let phase = 0;
  for (let from = 0; from < out.length; ) {
    const length = Math.floor((120 + 140 * random()) * 16);
    const pitch = 90 + 130 * random();
    const glide = (random() - 0.5) * 60;
    const tones = Array.from({ length: 12 }, (_, k) => random() / (1 + k / 3));
    for (let i = 0; i < length && from + i < out.length; i++) {
      phase += (2 * Math.PI * (pitch + (glide * i) / length)) / 16000;
      let sample = 0.3 * (random() - 0.5);
      for (let k = 0; k < tones.length; k++) sample += tones[k]! * Math.sin((k + 1) * phase);
      out[from + i] = loudness * Math.sin((Math.PI * i) / length) * sample;
    }
    from += length + Math.floor(60 * 16 * random());
  }
  return out;
}

/** The voice as it is sent: 24 kHz, 16-bit. */
function at24k(samples: Float64Array): Buffer {
  const pcm = Int16Array.from({ length: samples.length * 1.5 }, (_, i) => {
    const at = (i * 2) / 3;
    const left = Math.floor(at);
    return samples[left]! + ((samples[left + 1] ?? 0) - samples[left]!) * (at - left);
  });
  return Buffer.from(pcm.buffer);
}

type Frame = { before: Int16Array; after: Int16Array; speaking: boolean; echoing: boolean };

/** The caller's microphone while `agent` plays from `start`: an echo at `level`, and `caller`. */
function hear(
  guard: PlaybackReference,
  agent: Float64Array,
  options: { start?: number; echo?: number; caller?: Float64Array; delayMs?: (ms: number) => number; frameMs?: number; jitterMs?: number } = {},
): Frame[] {
  const { start = 1000, echo = 0.1, caller, frameMs = FRAME_MS, jitterMs = 0 } = options;
  const frames: Frame[] = [];
  const size = frameMs * 16;
  for (let from = 0; from + size <= agent.length; from += size) {
    const delay = (options.delayMs?.(from / 16) ?? DELAY_MS) * 16;
    const before = new Int16Array(size);
    let spoken = 0;
    let echoed = 0;
    for (let i = 0; i < size; i++) {
      const copy = echo * (agent[from + i - delay] ?? 0);
      const speech = caller?.[from + i] ?? 0;
      before[i] = copy + speech;
      spoken += speech ** 2;
      echoed += copy ** 2;
    }
    const after = before.slice();
    guard.filter(after, start + from / 16 + frameMs + ((from / size) * 7) % (jitterMs + 1));
    frames.push({ before, after, speaking: spoken > size * 50 ** 2, echoing: echoed > size * 50 ** 2 });
  }
  return frames;
}

const silenced = (frames: Frame[]) => frames.filter((f) => f.after.every((x) => x === 0)).length / frames.length;

describe("PlaybackReference", () => {
  const agent = voice(7, 4000, 6000);

  it("silences the agent's voice within a third of a second and keeps it silent", () => {
    const guard = new PlaybackReference();
    guard.sent(at24k(agent), 1000);
    const frames = hear(guard, agent, { jitterMs: 15 });
    expect(silenced(frames.slice((DELAY_MS + 340) / FRAME_MS).filter((f) => f.echoing))).toBeGreaterThan(0.9);
  });

  it.each([1, 0.5, 0.25, 0.12])("leaves a caller at %d of the agent's loudness alone when nothing echoes", (level) => {
    const frames = Array.from({ length: 12 }, (_, i) => {
      const guard = new PlaybackReference();
      guard.sent(at24k(agent), 1000);
      return hear(guard, agent, { echo: 0, caller: voice(977 * i + 13, 4000, 6000 * level) });
    }).flat();
    // Two voices can match by chance for a moment; a caller must not lose more than that.
    const changed = frames.filter(({ before, after }) => after.some((x, i) => x !== before[i]));
    expect(changed.length / frames.length).toBeLessThan(0.005);
  });

  it("lets a caller through who speaks over the echo", () => {
    for (const seed of [11, 23, 37, 59]) {
      const guard = new PlaybackReference();
      guard.sent(at24k(agent), 1000);
      const caller = voice(seed, 4000, 3000);
      caller.fill(0, 0, 1500 * 16);
      expect(silenced(hear(guard, agent, { caller }).filter((f) => f.speaking))).toBeLessThan(0.03);
    }
  });

  it("follows an echo whose delay moves", () => {
    const guard = new PlaybackReference();
    guard.sent(at24k(agent), 1000);
    const frames = hear(guard, agent, { delayMs: (ms) => (ms < 2000 ? 80 : 116) });
    expect(silenced(frames.slice(2600 / FRAME_MS).filter((f) => f.echoing))).toBeGreaterThan(0.9);
  });

  it.each([600, 900, 1200])("finds an echo that takes %d ms to come back", (delay) => {
    const long = voice(7, 8000, 6000);
    const guard = new PlaybackReference();
    guard.sent(at24k(long), 1000);
    const frames = hear(guard, long, { delayMs: () => delay });
    expect(silenced(frames.slice((delay + 500) / FRAME_MS).filter((f) => f.echoing))).toBeGreaterThan(0.9);
    expect(guard.echoDelayMs).toBeGreaterThan(delay - 3);
    expect(guard.echoDelayMs).toBeLessThan(delay + 3);
  });

  it("finds the echo again after a pause in the network makes it later", () => {
    const long = voice(7, 8000, 6000);
    const guard = new PlaybackReference();
    guard.sent(at24k(long), 1000);
    const frames = hear(guard, long, { delayMs: (ms) => (ms < 3000 ? 250 : 750) });
    expect(silenced(frames.slice(5000 / FRAME_MS).filter((f) => f.echoing))).toBeGreaterThan(0.9);
  });

  it("lets a caller through who speaks over an echo that takes long to come back", () => {
    for (const seed of [11, 23, 37, 59]) {
      const guard = new PlaybackReference();
      guard.sent(at24k(agent), 1000);
      const caller = voice(seed, 4000, 3000);
      caller.fill(0, 0, 1500 * 16);
      const frames = hear(guard, agent, { caller, delayMs: () => 800 });
      expect(silenced(frames.filter((f) => f.speaking))).toBeLessThan(0.03);
    }
  });

  it("finds the echo of the next reply sooner, and starts over for another caller", () => {
    const firstSilenced = (next: (guard: PlaybackReference) => void) => {
      const guard = new PlaybackReference();
      guard.sent(at24k(agent), 1000);
      hear(guard, agent);
      next(guard);
      const reply = voice(91, 2000, 6000);
      guard.sent(at24k(reply), 9000);
      return hear(guard, reply, { start: 9000 }).findIndex((f) => f.echoing && f.after.every((x) => x === 0));
    };
    const known = firstSilenced((guard) => guard.cleared(5000));
    const unknown = firstSilenced((guard) => guard.reset());
    expect(known).toBeGreaterThan(0);
    expect(known).toBeLessThan(unknown);
  });

  /** A guard that has heard one whole reply echo, and the time the next one is sent. */
  function afterOneReply(echo = 0.1): { guard: PlaybackReference; next: number } {
    const guard = new PlaybackReference();
    guard.sent(at24k(agent), 1000);
    hear(guard, agent, { echo, delayMs: () => 300 });
    return { guard, next: 7000 };
  }

  it.each([280, 300, 330])("silences the next reply from its first sound, back after %d ms instead of 300", (delay) => {
    const { guard, next } = afterOneReply();
    const reply = voice(19, 3000, 6000);
    guard.sent(at24k(reply), next);
    const frames = hear(guard, reply, { start: next, delayMs: () => delay });
    expect(silenced(frames.filter((f) => f.echoing).slice(0, 15))).toBeGreaterThan(0.9);
  });

  it.each([1, 0])("lets a caller through who starts to speak with the next reply, its echo at %d", (echoes) => {
    for (const seed of [11, 23, 37, 59]) {
      const { guard, next } = afterOneReply();
      const reply = voice(19, 3000, 6000);
      guard.sent(at24k(reply), next);
      const caller = voice(seed, 3000, 3000);
      caller.fill(0, 0, 300 * 16);
      const frames = hear(guard, reply, { start: next, echo: 0.1 * echoes, caller, delayMs: () => 300 });
      expect(silenced(frames.filter((f) => f.speaking).slice(0, 25))).toBeLessThan(0.15);
    }
  });

  it.each([300, 150])("keeps a caller of loudness %d, as quiet as the echo, who starts with the next reply", (loudness) => {
    for (const seed of [11, 23, 37, 59]) {
      const { guard, next } = afterOneReply(0.05);
      const reply = voice(19, 3000, 6000);
      guard.sent(at24k(reply), next);
      const caller = voice(seed, 3000, loudness);
      caller.fill(0, 0, 300 * 16);
      const frames = hear(guard, reply, { start: next, echo: 0, caller, delayMs: () => 300 });
      const spoken = frames.filter((f) => f.before.some((x) => Math.abs(x) > 20)).slice(0, 25);
      expect(silenced(spoken)).toBeLessThan(0.1);
    }
  });

  it("still knows what played before a clear, and expects nothing after it", () => {
    const guard = new PlaybackReference();
    guard.sent(at24k(agent), 1000);
    hear(guard, agent.subarray(0, 2000 * 16));
    guard.cleared(3000);
    // The relay plays on for nobody: from here the same sound is not an echo of it.
    const rest = hear(guard, agent.subarray(2000 * 16), { start: 3000, echo: 0, caller: agent.subarray(2000 * 16).map((x) => x / 10) });
    for (const { before, after } of rest) expect(after).toEqual(before);
  });

  it("keeps a reply of half a minute that is sent at once", () => {
    const long = voice(5, 30_000, 6000);
    const guard = new PlaybackReference();
    guard.sent(at24k(long), 1000);
    expect(silenced(hear(guard, long).filter((f) => f.echoing))).toBeGreaterThan(0.9);
  });

  it.each([10, 60, 100])("decides on frames of %d ms", (frameMs) => {
    const guard = new PlaybackReference();
    guard.sent(at24k(agent), 1000);
    const frames = hear(guard, agent, { frameMs });
    expect(silenced(frames.slice(600 / frameMs).filter((f) => f.echoing))).toBeGreaterThan(0.6);
  });
});
