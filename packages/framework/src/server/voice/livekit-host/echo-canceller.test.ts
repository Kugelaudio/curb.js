import { beforeAll, describe, expect, it } from "vitest";
import { AGENT, CALLER, mixed, pcm16, speech, startingAt, VOICE_RATE } from "../../../test-fixtures/synthetic-voice.js";
import { EchoCanceller } from "./echo-canceller.js";

const FRAME_MS = 20;
const SECONDS = 6;
const agent = startingAt(0, speech(AGENT, 24, SECONDS * 1000));
const echo = startingAt(120, agent, 0.3).subarray(0, agent.length);
/** The caller says something over the agent, well after the canceller has learned the echo. */
const caller = startingAt(4500, speech(CALLER, 2, 1000), 0.2);

function run(microphone: Float32Array, playing = agent, seconds = SECONDS): Int16Array {
  let clock = 0;
  const canceller = new EchoCanceller(() => clock);
  const out = new Int16Array((seconds * 1000 * VOICE_RATE) / 1000);
  for (let ms = 0; ms < seconds * 1000; ms += FRAME_MS) {
    clock = ms;
    canceller.played(pcm16(playing, ms, FRAME_MS), VOICE_RATE);
    clock = ms + FRAME_MS;
    out.set(canceller.process(pcm16(microphone, ms, FRAME_MS)), (ms * VOICE_RATE) / 1000);
  }
  return out;
}

const energy = (data: Int16Array, fromMs: number, toMs: number) =>
  data.subarray((fromMs * VOICE_RATE) / 1000, (toMs * VOICE_RATE) / 1000).reduce((sum, sample) => sum + sample ** 2, 0);
const decibels = (a: number, b: number) => 10 * Math.log10(a / b);

// Cancelling a six-second call is one synchronous run of a few seconds on a busy CI runner.
describe("the echo canceller", { timeout: 20_000 }, () => {
  // One call serves all three readings: nothing is delayed, so until the caller speaks it is an
  // echo-only call. Simulating it is what these tests cost.
  let oneCall: { microphone: Float32Array; out: Int16Array } | undefined;
  const call = () => {
    if (!oneCall) {
      const microphone = mixed(echo, caller);
      oneCall = { microphone, out: run(microphone) };
    }
    return oneCall;
  };
  // Simulated ahead of the first test: on a loaded CI machine it takes longer than a test's 5 s.
  beforeAll(() => void call(), 30_000);

  it("takes the agent's returning voice out of the microphone", () => {
    const { microphone, out } = call();
    expect(decibels(energy(pcm16(microphone), 4000, 4500), energy(out, 4000, 4500))).toBeGreaterThan(10);
  });

  it("has learned the echo by the second second of a call", () => {
    const { microphone, out } = call();
    expect(decibels(energy(pcm16(microphone), 1000, 2000), energy(out, 1000, 2000))).toBeGreaterThan(8);
  });

  it("leaves the caller who talks over the agent", () => {
    const { out } = call();
    const said = pcm16(mixed(caller));
    const difference = out.map((sample, i) => sample - said[i]!);
    expect(decibels(energy(said, 4500, 5500), energy(difference, 4500, 5500))).toBeGreaterThan(6);
  });

  it("changes nothing while the agent has played nothing", () => {
    const shortCaller = startingAt(200, speech(CALLER, 2, 1000), 0.2);
    const silence = new Float32Array(1.5 * VOICE_RATE);
    const microphone = mixed(shortCaller, silence);
    expect(run(microphone, silence, 1.5)).toEqual(pcm16(microphone));
  });
});
