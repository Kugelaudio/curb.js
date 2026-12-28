// Takes the agent's own voice out of the caller's audio, when it comes back louder than the
// caller: a browser whose echo cancellation is off or has lost its delay.
//
// A linear adaptive filter (partitioned blocks in the frequency domain) learns how what the
// agent played turns up in the microphone, up to `TAIL_MS` later, and subtracts that. Two
// copies of it run: one adapts all the time, and the one heard takes its weights only when it
// has been doing better. A caller talking over the agent derails the first, never the second.
// A block that comes out far below the echo taken from it holds only the filter's error, and is
// turned down.
//
// Nothing is delayed: every frame comes back as long as it went in.

const RATE = 16_000;
/** 10 ms, the frame both a phone line and a page send. */
const BLOCK = 160;
const FFT_SIZE = 512;
const BINS = FFT_SIZE / 2 + 1;
const TAIL_MS = 400;
const PARTITIONS = (TAIL_MS * RATE) / 1000 / BLOCK;
const REFERENCE = 30 * RATE;
const STEP = 0.5;
/** Mean power of a reference block with nothing in it to learn from. */
const QUIET = 1e-7;
/** The adapting filter must leave this much less than the one heard, ... */
const BETTER = 0.8;
/**
 * ... for this many blocks, before its weights are taken over. Fewer, and a filter that fitted
 * itself to the caller's first syllable is taken over, which lets the echo back in under it.
 */
const BETTER_BLOCKS = 10;
/**
 * The first blocks with echo to learn from are each learned from `PASSES` times, so that a caller
 * can talk over the call's opening. Once through that, once is enough, at a quarter of the cost.
 */
const LEARNING_BLOCKS = 500;
const PASSES = 4;
/** Partitions whose weights are cut back to one block in each pass; a few a time keeps it cheap. */
const CONSTRAINED = 4;
/**
 * Less left than this share of the echo taken out (-15 dB) is turned down by `RESIDUE_GAIN`. A
 * caller as loud as the echo, or well below it, is far above the line.
 */
const RESIDUE = 0.03;
const RESIDUE_GAIN = 0.1;

const cosines = Float64Array.from({ length: FFT_SIZE / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / FFT_SIZE));
const sines = Float64Array.from({ length: FFT_SIZE / 2 }, (_, i) => Math.sin((2 * Math.PI * i) / FFT_SIZE));
const reversed = Uint16Array.from({ length: FFT_SIZE }, (_, i) => {
  let out = 0;
  for (let bit = 1, value = i; bit < FFT_SIZE; bit <<= 1, value >>= 1) out = (out << 1) | (value & 1);
  return out;
});

type Spectrum = { re: Float64Array; im: Float64Array };
const spectrum = (): Spectrum => ({ re: new Float64Array(FFT_SIZE), im: new Float64Array(FFT_SIZE) });

/** In place, radix 2; `inverse` scales by 1/N. */
function fft({ re, im }: Spectrum, inverse = false): void {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = reversed[i]!;
    if (j <= i) continue;
    [re[i], re[j]] = [re[j]!, re[i]!];
    [im[i], im[j]] = [im[j]!, im[i]!];
  }
  const sign = inverse ? 1 : -1;
  for (let size = 2; size <= FFT_SIZE; size *= 2) {
    const half = size / 2;
    const step = FFT_SIZE / size;
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let i = 0; i < half; i++) {
        const a = start + i;
        const b = a + half;
        const c = cosines[i * step]!;
        const s = sign * sines[i * step]!;
        const tr = re[b]! * c - im[b]! * s;
        const ti = re[b]! * s + im[b]! * c;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
      }
    }
  }
  if (!inverse) return;
  for (let i = 0; i < FFT_SIZE; i++) {
    re[i]! /= FFT_SIZE;
    im[i]! /= FFT_SIZE;
  }
}

const modulo = (value: number, size: number) => ((value % size) + size) % size;

export class EchoCanceller {
  // What the agent played, by absolute sample number on the call's clock.
  private readonly reference = new Float32Array(REFERENCE);
  private referenceEnd = 0;
  private pausedAt: number | null = null;
  /** The sample number of the next microphone sample, on the same clock. */
  private position = -1;
  /** Spectra of the last `PARTITIONS` reference blocks, newest at `head`. */
  private readonly past = Array.from({ length: PARTITIONS }, spectrum);
  private head = 0;
  /** Power of each of those blocks, to know whether there is anything to cancel. */
  private readonly pastPower = new Float64Array(PARTITIONS);
  private readonly adapting = Array.from({ length: PARTITIONS }, spectrum);
  private readonly heard = Array.from({ length: PARTITIONS }, spectrum);
  private better = 0;
  private learned = 0;
  /** How fast each partition learns, around 1. */
  private readonly gains = new Float64Array(PARTITIONS);
  /** The partition whose weights are cut back to one block next. */
  private constrain = 0;
  private readonly estimate = spectrum();
  private readonly error = spectrum();
  private readonly power = new Float64Array(BINS);

  /** @param now The call's clock in milliseconds. */
  constructor(private readonly now: () => number) {}

  /** Agent audio handed to the speaker. It plays after what is already queued. */
  played(data: Int16Array, sampleRate: number, channels = 1): void {
    const frames = Math.floor(data.length / channels);
    const ratio = sampleRate / RATE;
    const length = Math.round(frames / ratio);
    const start = Math.max(this.referenceEnd, Math.round((this.pausedAt ?? this.now()) * (RATE / 1000)));
    for (let at = Math.max(this.referenceEnd, start - REFERENCE); at < start; at++) this.reference[modulo(at, REFERENCE)] = 0;
    for (let i = 0; i < length; i++) {
      const from = Math.min(frames - 1, Math.floor(i * ratio));
      const to = Math.max(from + 1, Math.min(frames, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = from; j < to; j++) sum += data[j * channels]!;
      this.reference[modulo(start + i, REFERENCE)] = sum / (to - from) / 32768;
    }
    this.referenceEnd = start + length;
  }

  /** The queued rest of the reply will not play. */
  cut(): void {
    const at = Math.round((this.pausedAt ?? this.now()) * (RATE / 1000));
    for (let i = at; i < this.referenceEnd; i++) this.reference[modulo(i, REFERENCE)] = 0;
    this.referenceEnd = Math.min(this.referenceEnd, at);
  }

  /** Replace the estimated continuation with the audio the listener actually resumes. */
  replayed(data: Int16Array, sampleRate: number, channels = 1): void {
    this.cut();
    this.played(data, sampleRate, channels);
  }

  pause(): void {
    this.pausedAt ??= this.now();
  }

  /** The queued rest plays from now on. */
  resume(): void {
    if (this.pausedAt === null) return;
    const from = Math.round(this.pausedAt * (RATE / 1000));
    const to = Math.round(this.now() * (RATE / 1000));
    this.pausedAt = null;
    const rest = Float32Array.from({ length: Math.max(0, this.referenceEnd - from) }, (_, i) => this.reference[modulo(from + i, REFERENCE)]!);
    for (let at = from; at < to && at < from + REFERENCE; at++) this.reference[modulo(at, REFERENCE)] = 0;
    for (let i = 0; i < rest.length; i++) this.reference[modulo(to + i, REFERENCE)] = rest[i]!;
    if (rest.length > 0) this.referenceEnd = to + rest.length;
  }

  /** Microphone audio that just arrived, mono at 16 kHz, without the agent in it. */
  process(data: Int16Array): Int16Array {
    const arrived = Math.round(this.now() * (RATE / 1000));
    // Counted in samples, so that network jitter does not move the echo. A gap starts over.
    if (this.position < 0 || Math.abs(arrived - (this.position + data.length)) > RATE / 4) {
      this.position = arrived - data.length;
      this.past.forEach((block) => (block.re.fill(0), block.im.fill(0)));
      this.pastPower.fill(0);
    }
    const out = new Int16Array(data);
    for (let offset = 0; offset < data.length; offset += BLOCK) {
      this.block(data, out, offset, Math.min(BLOCK, data.length - offset));
    }
    this.position += data.length;
    return out;
  }

  /** One block: `length` below `BLOCK` only at the end of an odd frame, which nothing learns from. */
  private block(mic: Int16Array, out: Int16Array, offset: number, length: number): void {
    // Echo never comes back before it played, so nothing later than this block is read: a reply
    // queued no further than real time has nothing later to give.
    const end = this.position + offset + length;
    this.head = modulo(this.head + 1, PARTITIONS);
    const newest = this.past[this.head]!;
    let blockPower = 0;
    // What is queued behind a pause has not been played.
    const playedTo = this.pausedAt === null ? this.referenceEnd : Math.min(this.referenceEnd, Math.round(this.pausedAt * (RATE / 1000)));
    for (let i = 0; i < FFT_SIZE; i++) {
      const at = end - FFT_SIZE + i;
      const sample = at >= 0 && at < playedTo && at >= this.referenceEnd - REFERENCE ? this.reference[modulo(at, REFERENCE)]! : 0;
      newest.re[i] = sample;
      newest.im[i] = 0;
      if (i >= FFT_SIZE - length) blockPower += sample ** 2 / length;
    }
    this.pastPower[this.head] = blockPower;
    fft(newest);
    // Nothing the agent played can be in this block: it is the caller's as it came.
    if (!this.pastPower.some((value) => value >= QUIET)) return;

    const heard = this.residual(this.heard, mic, offset, length);
    const adapted = this.residual(this.adapting, mic, offset, length);
    let micEnergy = 0;
    for (let i = 0; i < length; i++) micEnergy += (mic[offset + i]! / 32768) ** 2;

    this.better = adapted.energy < BETTER * heard.energy && adapted.energy < micEnergy ? this.better + 1 : 0;
    let chosen = heard;
    if (this.better >= BETTER_BLOCKS) {
      for (let p = 0; p < PARTITIONS; p++) {
        this.heard[p]!.re.set(this.adapting[p]!.re);
        this.heard[p]!.im.set(this.adapting[p]!.im);
      }
      chosen = adapted;
    }
    // A filter that adds sound is wrong about the room: leave the caller's audio alone.
    if (chosen.energy < micEnergy) {
      let echo = 0;
      for (let i = 0; i < length; i++) echo += (mic[offset + i]! / 32768 - chosen.samples[i]!) ** 2;
      const gain = chosen.energy < RESIDUE * echo ? RESIDUE_GAIN : 1;
      for (let i = 0; i < length; i++) out[offset + i] = Math.max(-32768, Math.min(32767, Math.round(gain * chosen.samples[i]! * 32768)));
    }
    if (length !== BLOCK) return;
    const passes = this.learned++ < LEARNING_BLOCKS ? PASSES : 1;
    this.adapt(adapted.samples);
    for (let pass = 1; pass < passes; pass++) this.adapt(this.residual(this.adapting, mic, offset, length).samples);
  }

  private residual(weights: Spectrum[], mic: Int16Array, offset: number, length: number): { samples: Float64Array; energy: number } {
    const { re, im } = this.estimate;
    re.fill(0);
    im.fill(0);
    for (let p = 0; p < PARTITIONS; p++) {
      const x = this.past[modulo(this.head - p, PARTITIONS)]!;
      const w = weights[p]!;
      for (let k = 0; k < BINS; k++) {
        re[k]! += x.re[k]! * w.re[k]! - x.im[k]! * w.im[k]!;
        im[k]! += x.re[k]! * w.im[k]! + x.im[k]! * w.re[k]!;
      }
    }
    for (let k = BINS; k < FFT_SIZE; k++) {
      re[k] = re[FFT_SIZE - k]!;
      im[k] = -im[FFT_SIZE - k]!;
    }
    fft(this.estimate, true);
    const samples = new Float64Array(length);
    let energy = 0;
    for (let i = 0; i < length; i++) {
      samples[i] = mic[offset + i]! / 32768 - re[FFT_SIZE - length + i]!;
      energy += samples[i]! ** 2;
    }
    return { samples, energy };
  }

  private adapt(residual: Float64Array): void {
    const { re, im } = this.error;
    re.fill(0);
    im.fill(0);
    re.set(residual, FFT_SIZE - BLOCK);
    fft(this.error);
    // Echo sits in a few partitions, around its delay. Those that already hold some of it learn
    // faster than the empty ones, which finds it in a second or two rather than ten.
    let total = 0;
    for (let p = 0; p < PARTITIONS; p++) {
      const w = this.adapting[p]!;
      let sum = 0;
      for (let k = 0; k < BINS; k++) sum += w.re[k]! ** 2 + w.im[k]! ** 2;
      this.gains[p] = Math.sqrt(sum);
      total += this.gains[p]!;
    }
    for (let p = 0; p < PARTITIONS; p++) this.gains[p] = total > 0 ? 0.5 + (PARTITIONS * this.gains[p]!) / (2 * total) : 1;
    this.power.fill(0);
    for (let p = 0; p < PARTITIONS; p++) {
      const x = this.past[modulo(this.head - p, PARTITIONS)]!;
      for (let k = 0; k < BINS; k++) this.power[k]! += this.gains[p]! * (x.re[k]! ** 2 + x.im[k]! ** 2);
    }
    let mean = 0;
    for (let k = 0; k < BINS; k++) mean += this.power[k]! / BINS;
    if (mean === 0) return;
    for (let p = 0; p < PARTITIONS; p++) {
      const x = this.past[modulo(this.head - p, PARTITIONS)]!;
      const w = this.adapting[p]!;
      for (let k = 0; k < BINS; k++) {
        // A bin the agent barely plays would otherwise take its weight from noise.
        const step = (STEP * this.gains[p]!) / (this.power[k]! + 0.1 * mean);
        w.re[k]! += step * (x.re[k]! * re[k]! + x.im[k]! * im[k]!);
        w.im[k]! += step * (x.re[k]! * im[k]! - x.im[k]! * re[k]!);
      }
    }
    for (let n = 0; n < CONSTRAINED; n++) {
      const w = this.adapting[this.constrain]!;
      this.constrain = (this.constrain + 1) % PARTITIONS;
      for (let k = BINS; k < FFT_SIZE; k++) {
        w.re[k] = w.re[FFT_SIZE - k]!;
        w.im[k] = -w.im[FFT_SIZE - k]!;
      }
      fft(w, true);
      w.re.fill(0, BLOCK);
      w.im.fill(0);
      fft(w);
    }
  }
}
