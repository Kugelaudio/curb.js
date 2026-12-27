/**
 * What else a caller's microphone picks up, made from numbers like `synthetic-voice.ts`, so a test
 * hears the same room every time: an office (ventilation, keyboards, a desk knock), people talking
 * further away, and a room full of them. Levels are set in decibels against the caller's own
 * speech, which is how a microphone sees them: a colleague two desks away is 12 to 18 dB quieter
 * than the person holding the phone.
 */

import { speech, VOICE_RATE, type Speaker } from "./synthetic-voice.js";

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** People near the caller, each another voice than `AGENT` and `CALLER`. */
export const COLLEAGUES: Speaker[] = [
  { id: 3, pitch: 168, tract: 1.04, tempo: 0.94 },
  { id: 4, pitch: 132, tract: 0.9, tempo: 1.06 },
  { id: 5, pitch: 224, tract: 1.16, tempo: 0.98 },
  { id: 6, pitch: 104, tract: 0.94, tempo: 1.1 },
];

/** Root mean square of `signal`, counting only its 20 ms blocks with sound in them. */
export function activeRms(signal: Float32Array): number {
  const block = VOICE_RATE / 50;
  let sum = 0;
  let count = 0;
  for (let from = 0; from < signal.length; from += block) {
    let energy = 0;
    const to = Math.min(signal.length, from + block);
    for (let i = from; i < to; i++) energy += signal[i]! ** 2;
    if (energy / (to - from) < 1e-7) continue;
    sum += energy;
    count += to - from;
  }
  return count === 0 ? 0 : Math.sqrt(sum / count);
}

/** `signal` scaled so its active level is `db` decibels against `reference`'s. */
export function atLevel(signal: Float32Array, reference: Float32Array, db: number): Float32Array {
  const gain = (activeRms(reference) / Math.max(1e-9, activeRms(signal))) * 10 ** (db / 20);
  return signal.map((sample) => sample * gain);
}

/** `signal` as a microphone hears it from across a room: no bass or treble, and smeared by the
 * room's reflections. */
export function distant(signal: Float32Array, seed: number): Float32Array {
  const reflections = random(seed);
  // A few dozen reflections over the first 120 ms, each quieter than the last.
  const taps = Array.from({ length: 40 }, (_, i) => ({
    delay: Math.round(((3 + i * 3 + reflections() * 3) * VOICE_RATE) / 1000),
    gain: 0.55 * Math.exp(-i / 12) * (reflections() < 0.5 ? -1 : 1),
  }));
  const out = new Float32Array(signal.length);
  let low = 0;
  let high = 0;
  for (let i = 0; i < out.length; i++) {
    let sample = signal[i]!;
    for (const { delay, gain } of taps) sample += i >= delay ? gain * signal[i - delay]! : 0;
    // Band-limited to roughly 250 Hz to 3 kHz.
    low += 0.6 * (sample - low);
    high += 0.1 * (low - high);
    out[i] = low - high;
  }
  return out;
}

/** `ms` of a colleague talking further away, in sentences with pauses between them. */
export function colleague(speaker: Speaker, ms: number, seed: number): Float32Array {
  const pauses = random(seed * 31 + 7);
  const out = new Float32Array((ms * VOICE_RATE) / 1000);
  let at = Math.round(pauses() * 0.2 * VOICE_RATE);
  let words = seed * 100;
  while (at < out.length) {
    const sentence = speech(speaker, (words += 1), 900 + pauses() * 1600);
    out.set(sentence.subarray(0, Math.min(sentence.length, out.length - at)), at);
    at += sentence.length + Math.round((150 + pauses() * 450) * (VOICE_RATE / 1000));
  }
  return distant(out, seed);
}

/** `ms` of a room of `people` talking at once, all of them further away. */
export function babble(ms: number, people: number, seed: number): Float32Array {
  const out = new Float32Array((ms * VOICE_RATE) / 1000);
  for (let person = 0; person < people; person++) {
    const voice = colleague(COLLEAGUES[person % COLLEAGUES.length]!, ms, seed * 10 + person);
    for (let i = 0; i < out.length; i++) out[i] += voice[i]!;
  }
  return out;
}

/**
 * `ms` of an office with nobody talking near the phone: ventilation (low rumble and pink noise),
 * mains hum, keyboards typed on in bursts, now and then a mouse click or a knock on the desk.
 * Full scale is -1..1; the ventilation alone sits near -50 dBFS, a keystroke peaks near -12 dBFS
 * and a knock near -6 dBFS.
 */
export function office(ms: number, seed: number): Float32Array {
  const noise = random(seed);
  const out = new Float32Array((ms * VOICE_RATE) / 1000);
  // Pink noise by the Voss-McCartney approximation (Paul Kellet's filter).
  let [b0, b1, b2, b3, b4, b5, b6] = [0, 0, 0, 0, 0, 0, 0];
  let rumble = 0;
  for (let i = 0; i < out.length; i++) {
    const white = noise() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;
    rumble += 0.004 * (white - rumble);
    const hum = 0.0015 * Math.sin((2 * Math.PI * 50 * i) / VOICE_RATE) + 0.0008 * Math.sin((2 * Math.PI * 100 * i) / VOICE_RATE);
    out[i] = 0.012 * pink + 0.25 * rumble + hum;
  }
  // Keystrokes: a short bright click and a duller bottoming-out, in bursts of typing.
  const click = (at: number, loudness: number, decayMs: number, brightness: number) => {
    let low = 0;
    const length = Math.round((decayMs * 6 * VOICE_RATE) / 1000);
    for (let i = 0; i < length && at + i < out.length; i++) {
      const white = noise() * 2 - 1;
      low += brightness * (white - low);
      out[at + i] += loudness * low * Math.exp(-i / ((decayMs * VOICE_RATE) / 1000));
    }
  };
  let at = Math.round(noise() * 0.3 * VOICE_RATE);
  while (at < out.length) {
    const keys = 4 + Math.floor(noise() * 14);
    for (let key = 0; key < keys && at < out.length; key++) {
      click(at, 0.22 + noise() * 0.12, 3, 0.7);
      click(at + Math.round(0.012 * VOICE_RATE), 0.12, 6, 0.25);
      at += Math.round((0.08 + noise() * 0.14) * VOICE_RATE);
    }
    if (noise() < 0.3) click(at, 0.15, 2, 0.9); // a mouse click
    if (noise() < 0.15) click(at + Math.round(0.1 * VOICE_RATE), 0.5, 18, 0.15); // a knock on the desk
    at += Math.round((0.25 + noise() * 0.9) * VOICE_RATE);
  }
  return out;
}
