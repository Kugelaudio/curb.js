// Tells the agent's own voice, returned by the caller's microphone, from the caller's.
//
// A browser cancels its own echo, but for some hundred milliseconds after the audio route
// changes (a headset, a car) the old delay no longer fits and pieces of the agent come back.
// Cancellation also distorts what it lets through, so waveforms no longer line up. What
// survives is where the energy sits along frequency: the harmonics of the voice. This compares
// those, per 10 ms, between the microphone and what the agent played up to `MAX_LAG_MS` before.
//
// It only ever answers "this was the agent, and nothing else": a voice it cannot explain, or
// too little of a match, counts as the caller.

const RATE = 16_000;
const HOP_MS = 10;
const HOP = (RATE * HOP_MS) / 1000;
const FFT_SIZE = 512;
/** ~190 Hz to 4 kHz: the voice harmonics a phone's speaker and microphone both carry. */
const FIRST_BIN = 6;
const BINS = 122;
/** Half of the moving average that removes the spectrum's envelope, which any two voices share. */
const SMOOTH = 4;
/** Quieter bins than this are the quantization of 16-bit audio. */
const FLOOR_DB = -82;

const MAX_LAG_MS = 1500;
const LAGS = MAX_LAG_MS / HOP_MS;
const REFERENCE_MS = 30_000;
const HISTORY_MS = 15_000;
const REFERENCE_FRAMES = REFERENCE_MS / HOP_MS;
const HISTORY = HISTORY_MS / HOP_MS;

/** Coarse bands, narrower at the bottom: the shape of the vowel, whoever says it. */
const BANDS = 14;
const BAND_EDGES = Array.from({ length: BANDS }, (_, band) => {
  const edge = (at: number) => Math.floor(BINS * (at / BANDS) ** 1.4);
  return { from: edge(band), to: Math.min(BINS, Math.max(edge(band) + 3, edge(band + 1))) };
});

/** Audio a delay is looked for in. One syllable matches some other syllable of the agent at some
 * delay; over a second only the echo keeps matching at the same one. */
const DELAY_WINDOW = 1200 / HOP_MS;
const DELAY_STEP = 100 / HOP_MS;
/** Look back past a short utterance for the quietest background. A zero in this
 * window keeps the ordinary match until there is sustained background sound. */
const BACKGROUND_FRAMES = 2500 / HOP_MS;
const MAX_BACKGROUND_POWER = 2e-5; // approximately -47 dBFS
/** That delay has to match this well, ... */
const DELAY_SCORE = 0.64;
/** ... better than every other delay by this much, ... */
const DELAY_MARGIN = 0.15;
/** ... and the vowels have to agree too. */
const SHAPE_SCORE = 0.4;
/** The delay moves by a frame or two with clock drift and packet timing. */
const DELAY_SLACK = 2;
/** Delays this close to the best one are its own flanks. */
const FLANK = 6;
/** Frames either side of a moment that are scored with it: 310 ms in all. */
const REACH = 15;
/** A moment is explained by the delay found around it from this score on. */
const EXPLAINED_SCORE = 0.42;
/** Too little to call it an echo. */
const MIN_ECHO_MS = 60;
/** A voice that does not match for this long is somebody else's. */
const MAX_UNEXPLAINED_MS = 60;
/** Silero's probability from which a moment counts as somebody speaking. */
const VOICED = 0.3;
/** Mean power of a moment nobody can be speaking in. The detector stays on for a while after a
 * voice ends, and cancellation leaves digital silence there. */
const SILENT = 1e-8;
/** Mean power from which a moment may be a voice too quiet for the detector: -76 dBFS. */
const AUDIBLE = 10 ** -7.6;
/** A pause this long parts two utterances. */
const PAUSE = 200 / HOP_MS;
/** Somebody is speaking when the last voiced moment is at most this old. */
const ONGOING = 60 / HOP_MS;
/** Queued audio this far past a pause may already be on its way to the speaker. */
const IN_FLIGHT_MS = 100;

/** Power of one 10 ms hop, without smearing a consonant across the FFT window. */
function hopPower(read: (i: number) => number): number {
  let sum = 0;
  for (let i = 0; i < HOP; i++) sum += read(i) ** 2;
  return sum / HOP;
}

export type EchoVerdict = "echo" | "caller" | "silence";

/** What the matcher saw in a stretch of microphone audio. */
export type EchoEvidence = { verdict: EchoVerdict; echoMs: number; unexplainedMs: number; lagsMs: number[]; windowFromMs: number | null; windowToMs: number | null };

const hann = Float64Array.from({ length: FFT_SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE));
const cosines = Float64Array.from({ length: FFT_SIZE / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / FFT_SIZE));
const sines = Float64Array.from({ length: FFT_SIZE / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / FFT_SIZE));
const reversed = Uint16Array.from({ length: FFT_SIZE }, (_, i) => {
  let out = 0;
  for (let bit = 1, value = i; bit < FFT_SIZE; bit <<= 1, value >>= 1) out = (out << 1) | (value & 1);
  return out;
});

/** In place, radix 2. */
function fft(re: Float64Array, im: Float64Array): void {
  for (let size = 2; size <= FFT_SIZE; size *= 2) {
    const half = size / 2;
    const step = FFT_SIZE / size;
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let i = 0; i < half; i++) {
        const a = start + i;
        const b = a + half;
        const c = cosines[i * step]!;
        const s = sines[i * step]!;
        const tr = re[b]! * c - im[b]! * s;
        const ti = re[b]! * s + im[b]! * c;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
      }
    }
  }
}

const re = new Float64Array(FFT_SIZE);
const im = new Float64Array(FFT_SIZE);
/** Log magnitude per bin of the last frame `spectrum` saw. */
const level = new Float32Array(BINS);
const wide = new Float64Array(BINS + 2 * SMOOTH);

/** Fills `level`, `fine` (the same with the envelope taken out) and `shape` (what the envelope
 * looks like, without its loudness). False when silent. */
function spectrum(read: (i: number) => number, fine: Float32Array, shape: Float32Array): boolean {
  let energy = 0;
  for (let i = 0; i < FFT_SIZE; i++) {
    const sample = read(i);
    energy += sample * sample;
    re[reversed[i]!] = sample * hann[i]!;
    im[i] = 0;
  }
  if (energy / FFT_SIZE < SILENT) return false;
  fft(re, im);
  for (let i = 0; i < wide.length; i++) {
    const bin = FIRST_BIN - SMOOTH + i;
    wide[i] = 10 * Math.log10((re[bin]! ** 2 + im[bin]! ** 2) / (FFT_SIZE / 4) ** 2 + 1e-10);
  }
  let sum = 0;
  for (let i = 0; i < 2 * SMOOTH; i++) sum += wide[i]!;
  for (let i = 0; i < BINS; i++) {
    sum += wide[i + 2 * SMOOTH]!;
    const value = wide[i + SMOOTH]!;
    level[i] = value;
    fine[i] = value - sum / (2 * SMOOTH + 1);
    sum -= wide[i]!;
  }
  let mean = 0;
  for (let band = 0; band < BANDS; band++) {
    const { from, to } = BAND_EDGES[band]!;
    let power = 0;
    for (let i = from; i < to; i++) power += 10 ** (level[i]! / 10);
    shape[band] = 10 * Math.log10(power / (to - from) + 1e-9);
    mean += shape[band]! / BANDS;
  }
  for (let band = 0; band < BANDS; band++) shape[band]! -= mean;
  return true;
}

const modulo = (value: number, size: number) => ((value % size) + size) % size;

/** Mono 16 kHz samples in -1..1 from a PCM16 frame of any rate and channel count. */
function toMono16k(data: Int16Array, sampleRate: number, channels: number): Float32Array {
  const frames = Math.floor(data.length / channels);
  const ratio = sampleRate / RATE;
  const out = new Float32Array(Math.round(frames / ratio));
  for (let i = 0; i < out.length; i++) {
    // Averages the samples an output sample covers: enough of a low pass for a comparison
    // that ends at 4 kHz.
    const from = Math.min(frames - 1, Math.floor(i * ratio));
    const to = Math.max(from + 1, Math.min(frames, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = from; j < to; j++) sum += data[j * channels]!;
    out[i] = sum / (to - from) / 32768;
  }
  return out;
}

export class EchoMatcher {
  // What the agent played, by absolute sample number on the call's clock.
  private readonly reference = new Float32Array((REFERENCE_MS * RATE) / 1000);
  /** One past the last sample handed to the speaker, which may lie in the future. */
  private referenceEnd = 0;
  /** While the speaker is paused, the audio queued from the pause on; a resume plays it. */
  private held: Float32Array[] | null = null;
  /** Audio sent just before a hold that can still be in flight when playout resumes. */
  private inFlight: { from: number; samples: Float32Array } | null = null;
  private readonly referenceFine = new Float32Array(REFERENCE_FRAMES * BINS);
  private readonly referenceShape = new Float32Array(REFERENCE_FRAMES * BANDS);
  /** Which frame a slot of `referenceFine` holds, and whether it has sound. */
  private readonly referenceFrame = new Float64Array(REFERENCE_FRAMES).fill(-1);
  private readonly referenceSound = new Uint8Array(REFERENCE_FRAMES);

  // The microphone: samples waiting for a full window, then one history slot per hop.
  private pending = new Float32Array(0);
  /** The frame number of the next hop, on the same clock. */
  private nextFrame = -1;
  private readonly frameAt = new Float64Array(HISTORY).fill(-1);
  private readonly voiced = new Uint8Array(HISTORY);
  private readonly ambient = new Float32Array(BACKGROUND_FRAMES);
  private readonly audible = new Uint8Array(HISTORY);
  private readonly micShape = new Float32Array(HISTORY * BANDS);
  private readonly micPower = new Float32Array(HISTORY);
  private readonly refPower = new Float32Array(REFERENCE_FRAMES);
  private readonly micEnergy = new Float32Array(HISTORY);
  private readonly cross = new Float32Array(HISTORY * LAGS);
  private readonly refEnergy = new Float32Array(HISTORY * LAGS);

  private readonly fine = new Float32Array(BINS);
  private readonly weight = new Float32Array(BINS);

  /** @param now The call's clock in milliseconds. */
  constructor(private readonly now: () => number) {}

  /** Agent audio handed to the speaker. It plays after what is already queued. */
  played(data: Int16Array, sampleRate: number, channels = 1): void {
    const samples = toMono16k(data, sampleRate, channels);
    if (this.held) this.held.push(samples);
    else this.write(samples, Math.max(this.referenceEnd, Math.round(this.now() * (RATE / 1000))));
  }

  /** Puts audio at sample `start`, adding it to any that is already there. */
  private write(samples: Float32Array, start: number): void {
    const size = this.reference.length;
    const end = this.referenceEnd;
    // A gap since the last reply holds audio of the ring's previous round.
    for (let at = Math.max(end, start - size); at < start; at++) this.reference[modulo(at, size)] = 0;
    for (let i = 0; i < samples.length; i++) {
      const slot = modulo(start + i, size);
      this.reference[slot] = samples[i]! + (start + i < end ? this.reference[slot]! : 0);
    }
    this.referenceEnd = Math.max(end, start + samples.length);
  }

  /** Forgets the audio from sample `at` on, which will not play there. */
  private forget(at: number): void {
    for (let i = at; i < this.referenceEnd; i++) this.reference[modulo(i, this.reference.length)] = 0;
    this.referenceEnd = Math.min(this.referenceEnd, at);
  }

  /** The queued rest of the reply will not play. */
  cut(): void {
    // While paused it waits in `held`, and what is left here may already have played.
    if (this.held) this.held = [];
    else this.forget(Math.round(this.now() * (RATE / 1000)));
  }

  pause(): void {
    if (this.held) return;
    const from = Math.round(this.now() * (RATE / 1000));
    const size = this.reference.length;
    const flightEnd = Math.min(this.referenceEnd, from + (IN_FLIGHT_MS * RATE) / 1000);
    this.inFlight = { from, samples: Float32Array.from({ length: Math.max(0, flightEnd - from) }, (_, i) => this.reference[modulo(from + i, size)]!) };
    this.held = [Float32Array.from({ length: Math.max(0, this.referenceEnd - from) }, (_, i) => this.reference[modulo(from + i, size)]!)];
    // Only what is in flight can still be heard from here, and stays where its echo is due.
    this.forget(from + (IN_FLIGHT_MS * RATE) / 1000);
  }

  /** The queued rest plays from now on. */
  resume(): void {
    if (!this.held) return;
    const to = Math.round(this.now() * (RATE / 1000));
    // After a short hold the audio in flight has not ended yet: either may be heard.
    let at = to;
    for (const samples of this.held) {
      this.write(samples, at);
      at += samples.length;
    }
    this.held = null;
    // What was compared during the pause did not see the audio that plays from here.
    for (let frame = Math.floor((to - FFT_SIZE) / HOP); frame * HOP <= to; frame++) {
      const slot = modulo(frame, REFERENCE_FRAMES);
      if (this.referenceFrame[slot] === frame) this.referenceFrame[slot] = -1;
    }
  }

  /** Replace the estimated continuation with the audio the listener actually resumes. */
  replayed(data: Int16Array, sampleRate: number, channels = 1): void {
    const from = Math.round(this.now() * (RATE / 1000));
    const oldEnd = this.referenceEnd;
    this.forget(from);
    this.write(toMono16k(data, sampleRate, channels), from);
    if (this.inFlight) {
      const offset = Math.max(0, from - this.inFlight.from);
      if (offset < this.inFlight.samples.length) this.write(this.inFlight.samples.subarray(offset), from);
      this.inFlight = null;
    }
    // A cached spectrum can straddle the replaced boundary or contain the old continuation.
    const end = Math.max(oldEnd, this.referenceEnd);
    for (let frame = Math.floor((from - FFT_SIZE) / HOP); frame * HOP < end; frame++) {
      const slot = modulo(frame, REFERENCE_FRAMES);
      if (this.referenceFrame[slot] === frame) this.referenceFrame[slot] = -1;
    }
  }

  /** Microphone audio that just arrived, and how likely the voice detector finds speech in it. */
  heard(data: Int16Array, sampleRate: number, channels: number, probability: number): void {
    const samples = toMono16k(data, sampleRate, channels);
    const arrived = Math.round(this.now() / HOP_MS);
    const expected = this.nextFrame + Math.round((this.pending.length + samples.length) / HOP);
    // Counted in samples, so that network jitter does not smear the delay. A gap starts over.
    if (this.nextFrame < 0 || Math.abs(arrived - expected) > 25) {
      this.ambient.fill(0);
      this.pending = new Float32Array(0);
      this.nextFrame = arrived - Math.round(samples.length / HOP);
    }
    const joined = new Float32Array(this.pending.length + samples.length);
    joined.set(this.pending);
    joined.set(samples, this.pending.length);
    let offset = 0;
    for (; offset + FFT_SIZE <= joined.length; offset += HOP) {
      this.compare(joined, offset, this.nextFrame, probability >= VOICED);
      this.nextFrame += 1;
    }
    this.pending = joined.slice(offset);
  }

  /** When the utterance going on now began, or null when nobody is speaking. */
  speakingSince(): number | null {
    let start = -1;
    for (let frame = this.nextFrame - 1, quiet = 0; quiet <= (start < 0 ? ONGOING : PAUSE); frame--) {
      const slot = modulo(frame, HISTORY);
      if (this.frameAt[slot] !== frame) break;
      quiet = this.voiced[slot] ? 0 : quiet + 1;
      if (quiet === 0) start = frame;
    }
    return start < 0 ? null : start * HOP_MS;
  }

  /** How much sound the microphone carried since `since`, whether or not it was a voice. */
  audibleMs(since: number): number {
    let count = 0;
    for (let frame = Math.max(Math.ceil(since / HOP_MS), this.nextFrame - HISTORY); frame < this.nextFrame; frame++) {
      const slot = modulo(frame, HISTORY);
      if (this.frameAt[slot] === frame) count += this.audible[slot]!;
    }
    return count * HOP_MS;
  }

  /** What the microphone carried from `since` to `until` on the call's clock. */
  evidence(since: number, until = Infinity, distorted = false): EchoEvidence {
    const last = Math.min(this.nextFrame, Math.ceil(until / HOP_MS)) - 1;
    const first = Math.max(Math.ceil(since / HOP_MS), last - HISTORY + 1 + DELAY_WINDOW);
    const voiced: number[] = [];
    let firstAvailable: number | null = null;
    let lastAvailable: number | null = null;
    for (let frame = first; frame <= last; frame++) {
      const slot = modulo(frame, HISTORY);
      if (this.frameAt[slot] !== frame) continue;
      firstAvailable ??= frame;
      lastAvailable = frame;
      if (this.voiced[slot]) voiced.push(frame);
    }
    // Bounds of available frames considered, on the call clock; end is exclusive.
    const window = { windowFromMs: firstAvailable === null ? null : firstAvailable * HOP_MS,
      windowToMs: lastAvailable === null ? null : (lastAvailable + 1) * HOP_MS };
    if (voiced.length === 0) return { verdict: "silence", echoMs: 0, unexplainedMs: 0, lagsMs: [], ...window };

    // Delays the echo had around here: more than one when the audio route changed.
    const delays: { from: number; to: number; lag: number }[] = [];
    for (let to = voiced[0]!; ; to = Math.min(last, to + DELAY_STEP)) {
      const from = to - DELAY_WINDOW;
      const lag = this.delay(from, to, distorted);
      if (lag !== null) delays.push({ from, to, lag });
      if (to >= last || to > voiced.at(-1)! + DELAY_WINDOW) break;
    }
    let echo = 0;
    for (const frame of voiced) {
      const explained = delays.some(({ from, to, lag }) => {
        if (frame < from || frame > to) return false;
        if (this.match(frame, last, lag) >= EXPLAINED_SCORE) return true;
        // A gain change inside the usual 310 ms window can hide an echo.
        // Require stronger local agreement in shorter windows (130 or 70 ms).
        return distorted && (this.match(frame, last, lag, 6) >= 0.5 || this.match(frame, last, lag, 3) >= 0.55);
      });
      if (explained) echo += 1;
    }
    const echoMs = echo * HOP_MS;
    const unexplainedMs = (voiced.length - echo) * HOP_MS;
    const verdict = echoMs >= MIN_ECHO_MS && unexplainedMs <= Math.min(MAX_UNEXPLAINED_MS, echoMs / 4) ? "echo" : "caller";
    const lagsMs = [...new Set(delays.map(({ lag }) => lag * HOP_MS))].sort((a, b) => a - b);
    if (verdict === "echo" && (this.callerOnset(voiced[0]!, last, lagsMs) ||
        (distorted && this.callerInGap(voiced[0]!, voiced.at(-1)!, lagsMs)))) {
      return { verdict: "caller", echoMs, unexplainedMs, lagsMs, ...window };
    }
    return { verdict, echoMs, unexplainedMs, lagsMs, ...window };
  }

  /** A quiet caller can surface in the gaps of a louder echo, below the
   * detector threshold. Keep the final if 60 ms above -60 dBFS in those gaps
   * cannot be matched to any of the candidate playback delays. */
  private callerInGap(first: number, last: number, lagsMs: number[]): boolean {
    let independentMs = 0;
    for (let frame = first; frame <= last; frame++) {
      const row = modulo(frame, HISTORY);
      if (this.frameAt[row] !== frame || this.voiced[row] || this.micPower[row]! < 1e-6) continue;
      if (lagsMs.some((ms) => this.match(frame, last, ms / HOP_MS, 3) >= EXPLAINED_SCORE)) continue;
      independentMs += HOP_MS;
      if (independentMs >= 60) return true;
    }
    return false;
  }

  /**
   * A caller may repeat the agent's words with nearly identical vowels. Check
   * the onset, including unvoiced consonants just before the detector fired.
   * Require 40 ms above -60 dBFS and at least 3 dB above every plausible
   * reference while playback is below -50 dBFS. Missing frames prove nothing.
   */
  private callerOnset(first: number, last: number, lagsMs: number[]): boolean {
    let independentMs = 0;
    for (let frame = first - 120 / HOP_MS; frame <= Math.min(last, first + 180 / HOP_MS); frame++) {
      const row = modulo(frame, HISTORY);
      if (this.frameAt[row] !== frame) continue;
      const mic = this.micPower[row]!;
      if (mic < 1e-6) continue;
      let loudest = 0;
      for (const lagMs of lagsMs) {
        for (let shift = -DELAY_SLACK; shift <= DELAY_SLACK; shift++) {
          const played = frame - lagMs / HOP_MS + shift;
          const slot = modulo(played, REFERENCE_FRAMES);
          if (this.referenceFrame[slot] !== played) loudest = Infinity;
          else loudest = Math.max(loudest, this.refPower[slot]!);
        }
      }
      if (loudest < 1e-5 && mic > 2 * loudest) independentMs += HOP_MS;
      if (independentMs >= 40) return true;
    }
    return false;
  }

  /** The one delay at which the microphone carried the agent in this window, or null. */
  private delay(from: number, to: number, distorted: boolean): number | null {
    const cross = new Float64Array(LAGS);
    const energy = new Float64Array(LAGS);
    let mic = 0;
    for (let frame = from; frame <= to; frame++) {
      const slot = modulo(frame, HISTORY);
      if (this.frameAt[slot] !== frame) continue;
      mic += this.micEnergy[slot]!;
      for (let lag = 0, at = slot * LAGS; lag < LAGS; lag++, at++) {
        cross[lag]! += this.cross[at]!;
        energy[lag]! += this.refEnergy[at]!;
      }
    }
    const scores = cross.map((value, lag) => value / Math.sqrt(mic * energy[lag]! + 1e-9));
    let best = 0;
    for (let lag = 1; lag < LAGS; lag++) if (scores[lag]! > scores[best]!) best = lag;
    // Distorted harmonics need two stronger checks: the winning delay
    // must stand out further from its rivals and the vowels must agree
    // more closely. The normal detector never takes this path.
    const weak = scores[best]! < DELAY_SCORE;
    if (weak && (!distorted || scores[best]! < 0.55)) return null;
    const margin = weak ? 0.2 : DELAY_MARGIN;
    for (let lag = 0; lag < LAGS; lag++) {
      if (Math.abs(lag - best) > FLANK && scores[lag]! > scores[best]! - margin) return null;
    }
    for (let lag = Math.max(0, best - 1); lag <= Math.min(LAGS - 1, best + 1); lag++) {
      if (this.sameShape(from, to, lag) >= (weak ? 0.5 : SHAPE_SCORE)) return best;
    }
    return null;
  }

  /** How well the vowels agree at `lag`: the correlation of the bands, each around its mean. */
  private sameShape(from: number, to: number, lag: number): number {
    let count = 0;
    const sums = Array.from({ length: BANDS }, () => ({ m: 0, r: 0, mm: 0, rr: 0, mr: 0 }));
    for (let frame = from; frame <= to; frame++) {
      const slot = modulo(frame, HISTORY);
      if (this.frameAt[slot] !== frame || this.micEnergy[slot] === 0) continue;
      const played = this.referenceSpectrum(frame - lag);
      count += 1;
      for (let band = 0; band < BANDS; band++) {
        const m = this.micShape[slot * BANDS + band]!;
        const r = played < 0 ? 0 : this.referenceShape[played * BANDS + band]!;
        const sum = sums[band]!;
        sum.m += m;
        sum.r += r;
        sum.mm += m * m;
        sum.rr += r * r;
        sum.mr += m * r;
      }
    }
    let cross = 0;
    let mic = 0;
    let reference = 0;
    for (const sum of sums) {
      cross += sum.mr - (sum.m * sum.r) / count;
      mic += sum.mm - (sum.m * sum.m) / count;
      reference += sum.rr - (sum.r * sum.r) / count;
    }
    return cross / Math.sqrt(mic * reference + 1e-9);
  }

  /** How well the microphone around `frame` matches what the agent played `lag` before. */
  private match(frame: number, last: number, lag: number, reach = REACH): number {
    let best = 0;
    for (let near = Math.max(0, lag - DELAY_SLACK); near <= Math.min(LAGS - 1, lag + DELAY_SLACK); near++) {
      let cross = 0;
      let energy = 0;
      let mic = 0;
      for (let at = frame - reach; at <= Math.min(last, frame + reach); at++) {
        const slot = modulo(at, HISTORY);
        if (this.frameAt[slot] !== at) continue;
        mic += this.micEnergy[slot]!;
        cross += this.cross[slot * LAGS + near]!;
        energy += this.refEnergy[slot * LAGS + near]!;
      }
      best = Math.max(best, cross / Math.sqrt(mic * energy + 1e-9));
    }
    return best;
  }

  private compare(samples: Float32Array, offset: number, frame: number, voiced: boolean): void {
    const slot = modulo(frame, HISTORY);
    this.frameAt[slot] = frame;
    let power = 0;
    for (let i = 0; i < FFT_SIZE; i++) power += samples[offset + i]! ** 2 / FFT_SIZE;
    this.micPower[slot] = hopPower((i) => samples[offset + i]!);
    this.ambient[modulo(frame, BACKGROUND_FRAMES)] = power;
    this.voiced[slot] = voiced && power >= SILENT ? 1 : 0;
    this.audible[slot] = power >= AUDIBLE ? 1 : 0;
    this.micEnergy[slot] = 0;
    const row = slot * LAGS;
    this.cross.fill(0, row, row + LAGS);
    this.refEnergy.fill(0, row, row + LAGS);
    // Nothing played recently: nothing to compare with, so this costs nothing while the caller talks.
    if (this.referenceEnd < (frame - LAGS) * HOP) return;
    // A fan or road noise also fills the gaps in the agent's speech. Exclude
    // steady, unvoiced sound only from the playback comparison. Preserve both
    // the detector and the quiet-caller evidence even when the room is loud.
    let background = MAX_BACKGROUND_POWER;
    for (let i = 0; i < BACKGROUND_FRAMES && background > 0; i++) background = Math.min(background, this.ambient[i]!);
    if (!voiced && power < 1.7 * background) return;
    if (!spectrum((i) => samples[offset + i]!, this.fine, this.micShape.subarray(slot * BANDS, (slot + 1) * BANDS))) return;
    let peak = -Infinity;
    for (let i = 0; i < BINS; i++) peak = Math.max(peak, level[i]!);
    // The strongest 35 dB count: below them is noise and what cancellation left behind.
    // The background is broadband. Give weight only to bins that stand
    // out from it. Digital silence leaves the original floor unchanged.
    const floor = Math.max(peak - 35, FLOOR_DB, 10 * Math.log10(background) - 7);
    let total = 0;
    for (let i = 0; i < BINS; i++) total += this.weight[i] = Math.max(0, level[i]! - floor);
    if (total === 0) return;
    let mic = 0;
    for (let i = 0; i < BINS; i++) {
      this.weight[i]! /= total;
      mic += this.weight[i]! * this.fine[i]! ** 2;
    }
    this.micEnergy[slot] = mic;
    for (let lag = 0; lag < LAGS; lag++) {
      const played = this.referenceSpectrum(frame - lag);
      if (played < 0) continue;
      const at = played * BINS;
      let cross = 0;
      let energy = 0;
      for (let i = 0; i < BINS; i++) {
        const reference = this.referenceFine[at + i]!;
        const weighted = this.weight[i]! * reference;
        cross += weighted * this.fine[i]!;
        energy += weighted * reference;
      }
      this.cross[row + lag] = cross;
      this.refEnergy[row + lag] = energy;
    }
  }

  /** The slot that holds the spectrum of what the agent played then; -1 for silence. */
  private referenceSpectrum(frame: number): number {
    const slot = modulo(frame, REFERENCE_FRAMES);
    if (this.referenceFrame[slot] !== frame) {
      const start = frame * HOP;
      const size = this.reference.length;
      const end = this.referenceEnd;
      const read = (i: number) => (start + i < end && start + i >= 0 ? this.reference[modulo(start + i, size)]! : 0);
      const fine = this.referenceFine.subarray(slot * BINS, (slot + 1) * BINS);
      const shape = this.referenceShape.subarray(slot * BANDS, (slot + 1) * BANDS);
      this.refPower[slot] = hopPower(read);
      this.referenceSound[slot] = spectrum(read, fine, shape) ? 1 : 0;
      this.referenceFrame[slot] = frame;
    }
    return this.referenceSound[slot] ? slot : -1;
  }
}
