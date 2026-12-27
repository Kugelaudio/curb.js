import { describe, expect, it } from "vitest";
import { AGENT, CALLER, mixed, pcm16, speech, startingAt, VOICE_RATE } from "../../../test-fixtures/synthetic-voice.js";
import { EchoCanceller } from "./echo-canceller.js";

const FRAME_MS = 20;
const SECONDS = 12;
const agent = startingAt(0, speech(AGENT, 24, SECONDS * 1000));
const echo = startingAt(120, agent, 0.3).subarray(0, agent.length);
/** The caller says something over the agent, well after the canceller has learned the echo. */
const caller = startingAt(9000, speech(CALLER, 2, 1000), 0.2);

function run(microphone: Float32Array, playing = agent): Int16Array {
  let clock = 0;
  const canceller = new EchoCanceller(() => clock);
  const out = new Int16Array((SECONDS * 1000 * VOICE_RATE) / 1000);
  for (let ms = 0; ms < SECONDS * 1000; ms += FRAME_MS) {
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

describe("the echo canceller", () => {
  // Both cancellation assertions read different windows of the same echo-only call.
  let echoOnlyRun: { microphone: Float32Array; out: Int16Array } | undefined;
  const runEchoOnly = () => {
    if (!echoOnlyRun) {
      const microphone = mixed(echo);
      echoOnlyRun = { microphone, out: run(microphone) };
    }
    return echoOnlyRun;
  };

  it("takes the agent's returning voice out of the microphone", () => {
    const { microphone, out } = runEchoOnly();
    expect(decibels(energy(pcm16(microphone), 6000, 9000), energy(out, 6000, 9000))).toBeGreaterThan(10);
  });

  it("has learned the echo by the second second of a call", () => {
    const { microphone, out } = runEchoOnly();
    expect(decibels(energy(pcm16(microphone), 1000, 2000), energy(out, 1000, 2000))).toBeGreaterThan(8);
  });

  it("leaves the caller who talks over the agent", () => {
    const out = run(mixed(echo, caller));
    const said = pcm16(mixed(caller));
    const difference = out.map((sample, i) => sample - said[i]!);
    expect(decibels(energy(said, 9000, 10_000), energy(difference, 9000, 10_000))).toBeGreaterThan(6);
  });

  it("changes nothing while the agent has played nothing", () => {
    const microphone = mixed(caller, new Float32Array(agent.length));
    expect(run(microphone, new Float32Array(agent.length))).toEqual(pcm16(microphone));
  });
});
