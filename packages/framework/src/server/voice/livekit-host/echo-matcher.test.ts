import { describe, expect, it } from "vitest";
import { AGENT, pcm16, returned, speech, startingAt, VOICE_RATE } from "../../../test-fixtures/synthetic-voice.js";
import { EchoMatcher } from "./echo-matcher.js";

const STEP_MS = 30;
/** Later than a hold lasts, so the echo of what was in flight arrives after the resume. */
const DELAY_MS = 500;
const PAUSE_MS = 2000;
const IN_FLIGHT_MS = 100;
const reply = startingAt(200, speech(AGENT, 11, 6000));
const samples = (ms: number) => (ms * VOICE_RATE) / 1000;

/** A stretch of the reply as the speaker played it: `ms` from `from` of the reply, at `at`. */
type Stretch = { at: number; from: number; ms: number };

/**
 * The whole reply is queued at once; `actions` happen to it at their times, and the microphone
 * returns what the speaker played. Returns the matcher's verdict on the echo of a stretch.
 */
function call(stretches: Stretch[], actions: [ms: number, "pause" | "resume" | "cut"][]) {
  let clock = 0;
  const matcher = new EchoMatcher(() => clock);
  matcher.played(pcm16(reply), VOICE_RATE);
  const speaker = new Float32Array(samples(8000));
  for (const { at, from, ms } of stretches) reply.subarray(samples(from), samples(from + ms)).forEach((sample, i) => (speaker[samples(at) + i]! += sample));
  const microphone = returned(speaker, 0.25, () => DELAY_MS);
  const pending = [...actions];
  for (let ms = 0; ms < 6000; ms += STEP_MS) {
    clock = ms + STEP_MS;
    while (pending.length > 0 && pending[0]![0] <= clock) matcher[pending.shift()![1]]();
    const data = pcm16(microphone, ms, STEP_MS);
    matcher.heard(data, VOICE_RATE, 1, data.reduce((sum, sample) => sum + sample ** 2, 0) / data.length > 60 ** 2 ? 1 : 0);
  }
  return ({ at, ms }: Stretch) => matcher.evidence(at + DELAY_MS, at + DELAY_MS + ms).verdict;
}

/** Everything up to the pause, and what was on its way to the speaker then. */
const beforePause: Stretch = { at: 0, from: 0, ms: PAUSE_MS + IN_FLIGHT_MS };
const inFlight: Stretch = { at: PAUSE_MS, from: PAUSE_MS, ms: IN_FLIGHT_MS };

describe("the echo matcher around a pause", () => {
  it.each([
    ["shorter than the audio in flight", 60],
    ["shorter than the echo delay", 300],
    ["longer than the echo delay", 900],
  ])("knows the echo of the audio in flight and of the replayed rest after a hold %s", (_, held) => {
    const rest: Stretch = { at: PAUSE_MS + held, from: PAUSE_MS, ms: 1500 };
    const verdict = call([beforePause, rest], [[PAUSE_MS, "pause"], [PAUSE_MS + held, "resume"]]);
    expect(verdict(inFlight)).toBe("echo");
    expect(verdict({ ...rest, at: rest.at + 300, ms: 700 })).toBe("echo");
  });

  it("knows the echo of the audio in flight when the held reply is cut", () => {
    const verdict = call([beforePause], [[PAUSE_MS, "pause"], [PAUSE_MS + 150, "cut"], [PAUSE_MS + 150, "resume"]]);
    expect(verdict(inFlight)).toBe("echo");
  });

  it("takes the rest of a cut reply for the caller, as it never played", () => {
    const never: Stretch = { at: PAUSE_MS + 700, from: PAUSE_MS + 700, ms: 700 };
    const verdict = call([beforePause, never], [[PAUSE_MS, "pause"], [PAUSE_MS + 150, "cut"], [PAUSE_MS + 150, "resume"]]);
    expect(verdict(never)).toBe("caller");
  });

  it("follows a reply that is paused and resumed again", () => {
    // Held from 2000 to 2300 ms and from 3000 to 3400 ms.
    const second: Stretch = { at: 2300, from: 2000, ms: 700 + IN_FLIGHT_MS };
    const third: Stretch = { at: 3400, from: 2700, ms: 1500 };
    const verdict = call([beforePause, second, third], [[2000, "pause"], [2300, "resume"], [3000, "pause"], [3400, "resume"]]);
    expect(verdict(inFlight)).toBe("echo");
    expect(verdict({ at: 3000, from: 2700, ms: IN_FLIGHT_MS })).toBe("echo");
    expect(verdict({ ...third, at: third.at + 300, ms: 700 })).toBe("echo");
  });
});

describe("the opening of a held reply", () => {
  it.each([60, 900])("recognizes the first resumed audio when the estimate is exact after a %i ms hold", (held) => {
    const rest: Stretch = { at: PAUSE_MS + held, from: PAUSE_MS, ms: 1500 };
    const verdict = call([beforePause, rest], [[PAUSE_MS, "pause"], [PAUSE_MS + held, "resume"]]);
    expect(verdict({ ...rest, ms: 300 })).toBe("echo");
  });

  // The acknowledgement is not wired to the matcher in this rollback. This known failure
  // records the opening that needs protection when acknowledged replay is restored.
  it.fails.each([60, 900])("recognizes the first resumed audio when acknowledgement is 200 ms earlier after a %i ms hold", (held) => {
    const rest: Stretch = { at: PAUSE_MS + held, from: PAUSE_MS - 200, ms: 1500 };
    const verdict = call([beforePause, rest], [[PAUSE_MS, "pause"], [PAUSE_MS + held, "resume"]]);
    expect(verdict({ ...rest, ms: 300 })).toBe("echo");
  });
});
