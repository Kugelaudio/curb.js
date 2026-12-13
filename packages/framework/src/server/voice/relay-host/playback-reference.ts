/**
 * Keeps the agent from hearing itself on a relayed browser call.
 *
 * The browser cancels most of the agent's voice before it reaches the microphone track. What is
 * left can be enough for voice activity detection, and the agent then interrupts itself. This
 * compares the caller's audio with the audio the agent sent and silences the frames that are a
 * quiet, delayed copy of it.
 *
 * It decides on each frame as it arrives, so it adds no delay. A caller comes first. Two voices
 * match by chance over a syllable, but each time at another delay, while an echo matches at the
 * same one again and again: the matches are added up per delay, nothing is silenced until one
 * delay stands out, and a frame louder than the echo can be passes unchanged.
 */

/** Samples per millisecond on the 16 kHz clock everything here runs on. */
const RATE = 16;
/** How much sent audio is kept: 65 s, since a long reply is sent faster than it plays. */
const HISTORY = 1 << 20;
const MASK = HISTORY - 1;
/** The longest delay between sending audio and hearing it back. A hosted call adds the way to the
 * relay and on to the browser, twice, and the browser's own buffers. */
const MAX_DELAY = 1500 * RATE;
/** Most echoes are back by then. A later match needs more proof, since searching longer also
 * finds more chance matches. */
const USUAL_DELAY = 500 * RATE;
/** One decision's length. A longer frame is decided in parts. */
const BLOCK = 10 * RATE;
/** What one comparison covers, and how often there is one. */
const WINDOW = 80 * RATE;
const COMPARE_EVERY = 30 * RATE;
/** Matches are added up per 2 ms of delay. */
const BUCKET = 2 * RATE;
const BUCKETS = MAX_DELAY / BUCKET;
/** The search reads every 16th sample, at every 4th delay. */
const STRIDE = 16;
const SPARSE = WINDOW / STRIDE;
const STEP = 4;
/** How much of the total the next comparison keeps. More makes a chance match rarer still, but
 * an echo takes longer to find: past 0.92 the agent could interrupt itself in a loud room. */
const KEEP = 0.9;
/** Comparisons before a delay is believed, and near one this call already proved. */
const PROOF = 6;
const KNOWN_PROOF = 3;
/** The mean share of the caller's energy that must be a copy at that delay. Another voice very
 * rarely reaches it and not for long; the echo of a loud, reverberant room stays above it. */
const ECHO = 0.32;
const LATE_ECHO = 0.4;
/** The share of the last 80 ms that must be a copy to call all of it the echo. */
const COPY = 0.55;
/** The same for one block, which a chance match reaches more easily but costs less. */
const BLOCK_COPY = 0.3;
/** How far above the expected echo a block may be, and the last blocks together before a caller
 * is believed to be speaking. That holds for a while, so their quiet sounds pass as well. */
const LOUDER = 2.4;
const SPEAKING = 2.4;
const SPEAKING_FOR = 600 * RATE;
/** A reply that starts after a pause comes back a little earlier or later than the last one. Until
 * its delay is proven, a block that is clearly a copy of the reply near that delay is silenced: for
 * this much sound, or until two comparisons find less of a copy than an echo would be. */
const PAUSE = 200 * RATE;
const SETTLING = 200 * RATE;
/** How much earlier than the last reply's the echo of this one may be back. */
const EARLIER = 80 * RATE;
/** What is compared for that, the share of it that must be a copy, and the share of the block
 * alone. Being as quiet as the echo is not enough, since a quiet caller is too. */
const ONSET = 30 * RATE;
const ONSET_COPY = 0.7;
const ONSET_BLOCK_COPY = 0.3;
/** How clear a copy must be, relative to how clear this call's echo usually is. Less of one is a
 * quiet caller mixed into it. At 0.7 the echo itself could still interrupt the agent. */
const CLEAR = 0.6;
/** How far from a proven delay the echo is looked for first. */
const NEAR = 40 * RATE;
/** An echo is quieter than the voice: at most this share of its energy. */
const LOUDEST_ECHO = 0.09;
/** How much of a sound's energy a room still holds 10 ms later. */
const ROOM = 0.75;
/** Quieter blocks than this, per sample, are nobody speaking. */
const QUIET = 16;

export class PlaybackReference {
  private sentPcm?: Int16Array;
  /** Where the kept audio starts and ends, on the estimated playout clock. */
  private first = 0;
  private end = 0;
  private carry: number[] = [];

  /** The caller's newest audio, before anything was silenced, and the time of its end. It is
   * counted in samples, because packets arrive unevenly. */
  private readonly heard = new Int16Array(WINDOW);
  private heardLength = 0;
  private clock = 0;
  private compareAt = 0;

  /** The matched share added up per delay, and the sum it is a share of. */
  private readonly matched = new Float64Array(BUCKETS);
  private readonly sparse = new Float64Array(SPARSE);
  private readonly lane = new Float64Array(MAX_DELAY / STRIDE + SPARSE);
  private readonly best = new Float64Array(BUCKETS);
  private compared = 0;
  private comparisons = 0;
  /** The echo's delay once it is proven, and whether it was heard there lately. */
  private delay = -1;
  private echoing = false;
  /** The echo's energy relative to the voice in the room, and that voice's energy now. */
  private level = 0;
  private room = 0;
  /** The share of the echo that is usually a copy: a reverberant room makes it less. */
  private usual = 0;
  /** When the newest reply starts, until its echo can be back. */
  private replyAt = -1;
  /** How much more sound is checked for the echo before its delay is proven. */
  private settling = 0;
  /** The smoothed energies of the caller's audio and of the echo expected in it. */
  private loud = 0;
  private expected = 0;
  private passUntil = 0;
  /** The share of the last 80 ms compared that was the echo. */
  private copy = 0;

  /** How long after it was sent the agent's voice came back, or null before an echo was found. */
  get echoDelayMs(): number | null {
    return this.delay < 0 ? null : Math.round(this.delay / RATE);
  }

  /** The playback was told to stop: what has not played never will, and what has can still echo. */
  cleared(now = performance.now()): void {
    this.end = Math.max(this.first, Math.min(this.end, Math.round(now * RATE)));
    this.carry = [];
  }

  /** Another caller is heard, in another room. */
  reset(): void {
    this.sentPcm = undefined;
    this.first = this.end = 0;
    this.carry = [];
    this.forget();
    this.delay = this.replyAt = -1;
    this.level = this.usual = this.settling = 0;
  }

  /** 24 kHz voice on its way to the caller. It plays after what was sent before it. */
  sent(bytes: Buffer, now = performance.now()): void {
    const start = Math.round(now * RATE);
    if (!this.sentPcm || start >= this.end + PAUSE) this.replyAt = start;
    if (!this.sentPcm || start > this.end + MAX_DELAY) {
      this.sentPcm ??= new Int16Array(HISTORY);
      // The silence before a reply counts as sent, or its first 80 ms could not be compared.
      this.first = this.end = start - WINDOW;
      this.carry = [];
    }
    const pcm = this.sentPcm;
    while (this.end < start) pcm[this.end++ & MASK] = 0;
    // Three samples at 24 kHz are two at 16 kHz; a triple can span two chunks.
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      this.carry.push(bytes.readInt16LE(i));
      if (this.carry.length === 3) {
        pcm[this.end++ & MASK] = this.carry[0]!;
        pcm[this.end++ & MASK] = (this.carry[1]! + this.carry[2]!) / 2;
        this.carry.length = 0;
      }
    }
    this.first = Math.max(this.first, this.end - HISTORY);
  }

  /** Silence, in place, the parts of the caller's 16 kHz audio that are the agent's own voice. */
  filter(input: Int16Array, now = performance.now()): void {
    const time = Math.round(now * RATE);
    if (!this.sentPcm || time > this.end + MAX_DELAY) {
      // Nothing can be echoing, and what comes next does not follow on from what was heard.
      this.forget();
      return;
    }
    if (!this.heardLength || Math.abs(time - this.clock - input.length) > 100 * RATE) {
      this.forget();
      this.clock = time - input.length;
    }
    for (let from = 0; from < input.length; ) {
      const left = input.length - from;
      const to = left < 2 * BLOCK ? input.length : from + BLOCK;
      this.filterBlock(input.subarray(from, to));
      from = to;
    }
  }

  /** Start comparing anew. A proven delay stays known, and has to be proved again to count. */
  private forget(): void {
    if (!this.heardLength) return;
    this.heardLength = this.compareAt = this.passUntil = this.copy = 0;
    this.matched.fill(0);
    this.compared = this.comparisons = 0;
    this.echoing = false;
    this.room = this.loud = this.expected = 0;
  }

  private filterBlock(block: Int16Array): void {
    const n = block.length;
    const heard = this.heard;
    heard.copyWithin(0, n);
    heard.set(block, heard.length - n);
    this.heardLength = Math.min(heard.length, this.heardLength + n);
    this.clock += n;

    const energy = energyOf(block);
    if (this.replyAt >= 0 && this.clock >= this.replyAt + Math.max(0, this.delay - EARLIER)) this.settle();
    if (energy >= n * QUIET && this.heardLength === WINDOW && this.clock >= this.compareAt) {
      this.compareAt = this.clock + COMPARE_EVERY;
      this.compare();
    }
    if (!this.echoing) {
      if (this.settling > 0) this.filterUnproven(block, energy);
      return;
    }

    // The two clocks drift apart slowly, so the delay is followed from block to block.
    const best = this.closest(block, this.delay - 6, this.delay + 6);
    this.room = Math.max(ROOM * this.room, best.power);
    const echo = this.level * this.room;
    this.loud = 0.85 * this.loud + energy;
    this.expected = 0.85 * this.expected + echo;
    if (energy < n * QUIET) return;
    if (best.energy >= 0.9 * energy) this.delay = best.delay;

    const clear = CLEAR * this.usual;
    const copied = best.energy >= Math.max(BLOCK_COPY, clear) * energy;
    if (!copied && this.loud > SPEAKING * this.expected) this.passUntil = this.clock + SPEAKING_FOR;
    if (this.clock < this.passUntil || energy > LOUDER * echo) return;
    if (copied || this.copy >= Math.max(COPY, clear)) block.fill(0);
  }

  /** The echo of a new reply can be back: it is proved anew, at a level this call may already know. */
  private settle(): void {
    this.replyAt = -1;
    this.matched.fill(0);
    this.compared = this.comparisons = this.copy = 0;
    this.room = this.loud = this.expected = 0;
    this.echoing = false;
    this.settling = this.level > 0 ? SETTLING : 0;
  }

  /** Silence a block that the newest sound shows to be a copy of the reply, near the known delay. */
  private filterUnproven(block: Int16Array, energy: number): void {
    const n = block.length;
    if (energy < n * QUIET) return;
    this.settling -= n;
    const newest = this.heard.subarray(WINDOW - ONSET);
    const best = this.nearKnown(newest);
    if (best.power === 0 || best.energy < ONSET_COPY * energyOf(newest)) return;
    if (best.energy > LOUDER * this.level * best.power) return;
    const own = this.closest(block, best.delay - 2, best.delay + 2);
    if (own.energy >= ONSET_BLOCK_COPY * energy) block.fill(0);
  }

  /** The delay around the known one at which the sent audio matches `samples` best. It is found
   * coarsely first, and only as a copy that is not upside down, which a chance match often is. */
  private nearKnown(samples: Int16Array): Match {
    const pcm = this.sentPcm!;
    const start = this.clock - samples.length;
    const high = Math.min(this.delay + EARLIER, start - this.first);
    let delay = -1;
    let score = 0;
    for (let d = Math.max(0, this.clock - this.end, this.delay - EARLIER); d <= high; d += 2) {
      let dot = 0;
      let sum = 0;
      for (let i = 0; i < samples.length; i += 4) {
        const y = pcm[(start - d + i) & MASK]!;
        dot += y * samples[i]!;
        sum += y * y;
      }
      if (sum * 4 > samples.length * QUIET && dot > 0 && dot * dot > score * sum) {
        score = (dot * dot) / sum;
        delay = d;
      }
    }
    return delay < 0 ? { delay, energy: 0, power: 0 } : this.closest(samples, delay - 2, delay + 2);
  }

  /** Compare the last 80 ms with the sent audio at every delay, and add up what matched. */
  private compare(): void {
    const window = this.heard;
    const energy = energyOf(window);
    const { matched } = this;
    for (let i = 0; i < BUCKETS; i++) matched[i]! *= KEEP;
    this.compared = KEEP * this.compared + 1;
    this.comparisons++;

    // While the echo is where it was, only its surroundings are compared.
    const low = this.echoing ? Math.max(0, this.delay - NEAR) : 0;
    const high = this.echoing ? Math.min(MAX_DELAY - 1, this.delay + NEAR) : MAX_DELAY - 1;
    this.addMatches(Math.floor(low / BUCKET), Math.floor(high / BUCKET));
    let top = 0;
    for (let i = 1; i < BUCKETS; i++) if (matched[i]! > matched[top]!) top = i;
    const at = (top + 0.5) * BUCKET;
    const known = this.delay >= 0 && Math.abs(at - this.delay) <= NEAR;
    const share = known || at < USUAL_DELAY ? ECHO : LATE_ECHO;
    const proven = this.comparisons >= (known ? KNOWN_PROOF : PROOF) && matched[top]! >= share * this.compared;
    if (!proven) {
      if (this.comparisons >= 2 && matched[top]! < 0.3 * this.compared) this.settling = 0;
      if (this.echoing && matched[top]! < 0.2 * this.compared) this.echoing = false;
      this.copy = 0;
      if (!this.echoing) return;
    }
    // A vowel also matches one pitch period off, so the delay moves only to a clearly better one.
    const held = this.echoing ? matched[Math.min(BUCKETS - 1, Math.floor(this.delay / BUCKET))]! : 0;
    const centre = this.echoing && matched[top]! < 1.2 * held ? this.delay : at;
    const best = this.closest(window, Math.round(centre) - BUCKET, Math.round(centre) + BUCKET);
    this.copy = best.energy / energy;
    if (this.copy < ECHO || energy > LOUDEST_ECHO * best.power) return;
    const level = energy / best.power;
    this.usual = this.usual ? this.usual + 0.05 * (this.copy - this.usual) : this.copy;
    this.level = this.echoing ? 0.8 * this.level + 0.2 * level : level;
    // What sounded like a caller was the echo, not proven yet or at a delay that had moved.
    const moved = Math.abs(best.delay - this.delay) > 5 * RATE;
    if (!this.echoing || (moved && this.copy >= COPY)) this.passUntil = 0;
    this.delay = best.delay;
    if (!this.echoing) this.lookBack();
    this.echoing = true;
  }

  /** Catch up on what the room already holds when the echo is found, or the first syllable still
   * dying away would pass for a caller. */
  private lookBack(): void {
    this.room = this.loud = this.expected = 0;
    for (let from = 0; from < WINDOW - BLOCK; from += BLOCK) {
      const at = this.clock - WINDOW + from - this.delay;
      let power = 0;
      const to = Math.min(at + BLOCK, this.end);
      for (let i = Math.max(at, this.first); i < to; i++) power += this.sentPcm![i & MASK]! ** 2;
      this.room = Math.max(ROOM * this.room, power);
      this.loud = 0.85 * this.loud + energyOf(this.heard.subarray(from, from + BLOCK));
      this.expected = 0.85 * this.expected + this.level * this.room;
    }
  }

  /** Add the share of the last 80 ms that each bucket's best delay matches. Every 16th sample is
   * read, at every 4th delay. This is nearly all the work there is, so the sent samples one pass
   * reads are first laid side by side, and their energy is carried on from delay to delay. */
  private addMatches(first: number, last: number): void {
    const { matched, sparse, lane } = this;
    const pcm = this.sentPcm!;
    const start = this.clock - WINDOW;
    let heard = 0;
    for (let k = 0; k < SPARSE; k++) heard += (sparse[k] = this.heard[k * STRIDE]!) ** 2;
    if (!heard) return;
    // Only audio that was sent counts, and only as far back as it is kept.
    const low = Math.max(first * BUCKET, Math.ceil((this.clock - this.end) / STEP) * STEP);
    const high = Math.min((last + 1) * BUCKET - 1, start - this.first);
    const floor = (WINDOW * QUIET) / STRIDE;
    const best = this.best.fill(0);
    for (let offset = low; offset < low + STRIDE && offset <= high; offset += STEP) {
      // The delays 16 samples apart, from the longest: each reads one place further on.
      const delays = Math.floor((high - offset) / STRIDE) + 1;
      const longest = offset + (delays - 1) * STRIDE;
      for (let i = 0, at = start - longest; i < delays + SPARSE - 1; i++, at += STRIDE) lane[i] = pcm[at & MASK]!;
      let sum = 0;
      for (let k = 0; k < SPARSE - 1; k++) sum += lane[k]! ** 2;
      for (let i = 0; i < delays; i++) {
        sum += lane[i + SPARSE - 1]! ** 2;
        // Near silence matches anything.
        if (sum >= floor) {
          let dot = 0;
          for (let k = 0; k < SPARSE; k += 4) {
            dot +=
              lane[i + k]! * sparse[k]! +
              lane[i + k + 1]! * sparse[k + 1]! +
              lane[i + k + 2]! * sparse[k + 2]! +
              lane[i + k + 3]! * sparse[k + 3]!;
          }
          const bucket = Math.floor((longest - i * STRIDE) / BUCKET);
          if (dot * dot > best[bucket]! * sum) best[bucket] = (dot * dot) / sum;
        }
        sum -= lane[i]! ** 2;
      }
    }
    for (let i = first; i <= last; i++) matched[i]! += best[i]! / heard;
  }

  /** The delay from `low` to `high` at which the sent audio matches `samples`, the caller's
   * newest, best. */
  private closest(samples: Int16Array, low: number, high: number): Match {
    const pcm = this.sentPcm!;
    const start = this.clock - samples.length;
    const to = Math.min(high, start - this.first);
    let delay = -1;
    let energy = 0;
    let power = 0;
    for (let d = Math.max(low, 0, start + samples.length - this.end); d <= to; d++) {
      const at = start - d;
      let dot = 0;
      let sum = 0;
      for (let j = 0; j < samples.length; j++) {
        const y = pcm[(at + j) & MASK]!;
        dot += y * samples[j]!;
        sum += y * y;
      }
      // Near silence matches anything.
      if (sum < samples.length * QUIET) continue;
      if (dot * dot > energy * sum) {
        delay = d;
        energy = (dot * dot) / sum;
        power = sum;
      }
    }
    return { delay, energy, power };
  }
}

type Match = { delay: number; energy: number; power: number };

function energyOf(samples: Int16Array): number {
  let energy = 0;
  for (const x of samples) energy += x * x;
  return energy;
}
