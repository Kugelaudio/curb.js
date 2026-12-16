/**
 * Speech-like audio made from numbers, for tests that tell one voice from another without a
 * recording in the repository: syllables with the pitch, harmonics and formants of a voice. The
 * same `words` from two speakers have the same vowels in the same order, and a different pitch,
 * vocal tract and timing.
 */

export const VOICE_RATE = 16_000;

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** First, second and third formant of some vowels, in Hz. */
const VOWELS = [[280, 2250, 2900], [400, 2000, 2550], [550, 1770, 2490], [690, 1660, 2490], [710, 1100, 2450], [450, 900, 2400], [310, 870, 2250], [500, 1350, 1700]];

export type Speaker = { id: number; pitch: number; tract: number; tempo: number };
export const AGENT: Speaker = { id: 1, pitch: 205, tract: 1.12, tempo: 1 };
export const CALLER: Speaker = { id: 2, pitch: 118, tract: 0.96, tempo: 1.13 };

/** `ms` of `speaker` saying `words`, in -1..1 at `VOICE_RATE`, about 0.5 at its loudest. */
export function speech(speaker: Speaker, words: number, ms: number): Float32Array {
  const out = new Float32Array((ms * VOICE_RATE) / 1000);
  const said = random(words);
  const own = random(speaker.id * 7919 + words);
  let phase = 0;
  let from = 0;
  while (from < out.length) {
    const [start, end] = [VOWELS[Math.floor(said() * VOWELS.length)]!, VOWELS[Math.floor(said() * VOWELS.length)]!];
    const length = Math.round((140 + said() * 120) * speaker.tempo * (0.9 + own() * 0.2) * (VOICE_RATE / 1000));
    const pitch = speaker.pitch * (0.85 + own() * 0.35);
    const glide = (own() - 0.5) * 0.3;
    for (let i = 0; i < length && from + i < out.length; i++) {
      const at = i / length;
      const f0 = pitch * (1 + glide * at);
      phase += (2 * Math.PI * f0) / VOICE_RATE;
      let sample = 0;
      for (let harmonic = 1; harmonic * f0 < 4000; harmonic++) {
        let gain = 0.02;
        for (let formant = 0; formant < 3; formant++) {
          const center = (start[formant]! * (1 - at) + end[formant]! * at) * speaker.tract;
          gain += 0.7 ** formant / (1 + ((harmonic * f0 - center) / 90) ** 2);
        }
        sample += gain * Math.sin(harmonic * phase);
      }
      out[from + i] = 0.2 * sample * Math.sin(Math.PI * at) ** 0.5;
    }
    // Mostly the next syllable follows at once; now and then a word ends.
    from += length + Math.round((said() < 0.25 ? 70 : 15) * (VOICE_RATE / 1000));
  }
  return out;
}

/** What a browser's echo cancellation lets through: quieter, with bands missing and the loudest
 * parts clipped, from `delayMs(ms)` after it played. */
export function returned(played: Float32Array, gain: number, delayMs: (atMs: number) => number): Float32Array {
  const noise = random(99);
  const out = new Float32Array(played.length);
  let low = 0;
  for (let i = 0; i < out.length; i++) {
    const from = i - Math.round((delayMs((i * 1000) / VOICE_RATE) * VOICE_RATE) / 1000);
    const sample = from >= 0 ? played[from]! : 0;
    // A speaker without bass, and a level that wanders as the canceller adapts.
    low += 0.12 * (sample - low);
    const wander = 0.65 + 0.35 * Math.sin((2 * Math.PI * i) / (VOICE_RATE * 0.37));
    out[i] = gain * wander * Math.max(-0.3, Math.min(0.3, sample - low)) + (noise() - 0.5) * 0.0006;
  }
  return out;
}

export function mixed(...signals: Float32Array[]): Float32Array {
  return Float32Array.from({ length: Math.max(...signals.map(({ length }) => length)) }, (_, i) => signals.reduce((sum, signal) => sum + (signal[i] ?? 0), 0));
}

/** `signal` heard from `ms` on. */
export function startingAt(ms: number, signal: Float32Array, gain = 1): Float32Array {
  const offset = (ms * VOICE_RATE) / 1000;
  return Float32Array.from({ length: offset + signal.length }, (_, i) => (i < offset ? 0 : gain * signal[i - offset]!));
}

export function pcm16(signal: Float32Array, fromMs = 0, ms = (signal.length * 1000) / VOICE_RATE): Int16Array {
  const from = Math.round((fromMs * VOICE_RATE) / 1000);
  return Int16Array.from({ length: Math.round((ms * VOICE_RATE) / 1000) }, (_, i) => Math.round(Math.max(-1, Math.min(1, signal[from + i] ?? 0)) * 32767));
}

/** The same 16-bit audio at another rate. */
export function resampled(data: Int16Array, rate: number): Int16Array {
  return Int16Array.from({ length: Math.floor((data.length * rate) / VOICE_RATE) }, (_, i) => {
    const at = (i * VOICE_RATE) / rate;
    const before = data[Math.floor(at)] ?? 0;
    return before + ((data[Math.floor(at) + 1] ?? before) - before) * (at % 1);
  });
}
