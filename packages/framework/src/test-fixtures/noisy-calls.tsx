import { initializeLogger, stt, tokenize, tts } from "@livekit/agents";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../agent-session.js";
import type { CallReporter } from "../hosted/call-reporter.js";
import { Agent, AgentSiteRuntime, SystemPrompt } from "../index.js";
import { RELAY_VOICE_SAMPLE_RATE } from "../relay-wire.js";
import { atLevel, babble, colleague, COLLEAGUES, office } from "./noisy-microphone.js";
import { BROWSER, FakeRelay, PHONE, SilentTTS } from "./relay-voice.js";
import { AGENT, CALLER, mixed, pcm16, resampled, returned, speech, startingAt, VOICE_RATE } from "./synthetic-voice.js";
import { loadSileroVad, startVoiceAgent } from "../server/voice/livekit-host/host.js";
import type { VoiceProviders } from "../server/voice/providers.js";
import { openRelayCall } from "../server/voice/relay-host/relay-call-room.js";

/**
 * A caller in an office, on LiveKit's real `AgentSession` with the real Silero detector the
 * framework loads, with the noise guard turned on (`VOICE_NOISE_GUARD=1`) and unset: while the agent speaks, what the microphone also picks up (ventilation,
 * keyboards, a knock on the desk, colleagues talking further away, a room of them) must not stop
 * the reply, and the caller must still stop it, with a short word or a sentence, at a normal
 * level or a quieter one, over the same noise. Without the guard, whatever a speech-to-text
 * writes down reaches the agent; with it, a final of speech heard only over the reply and below
 * the caller's level is dropped, unless it only says to stop.
 *
 * Every sound is made from numbers (`noisy-microphone.ts`, `synthetic-voice.ts`), so each run
 * hears the same room. With `BARGE_IN_REPORT=1` each file prints what each case did.
 *
 * The calls run on real time, so nearly all of a case is waiting, and the cases run side by side.
 * Browser and phone calls are a test file each (`noisy-microphone-browser.test.tsx` and
 * `noisy-microphone-phone.test.tsx`), so two workers share the detector's work: one thread running
 * every case would be busy all the time and its calls would fall behind.
 *
 * Which cases run where:
 * - With the guard on, every kind of room is heard twice and every interruption once, shared out
 *   between the two files: the noise guard does not know what kind of call it is on. Both files
 *   hear the agent's own voice, a stop word and a sentence, because the echo guard beside it does
 *   tell the two apart.
 * - Without the guard each file plays one room with words in it, whose words must reach the agent
 *   there, and one interruption: a call without it takes the same path for every room.
 * That is twelve cases a file, what vitest.config.ts lets one worker run together (maxConcurrency),
 * so a file takes as long as one call. The browser file has one more, for the stop word of a
 * caller who drops their voice, which waits for a place. CI runs both on one platform (LINUX_TESTS
 * in scripts/ci-graph.mjs).
 */

process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[noisy-calls] unhandled rejection: ${String(reason)}\n`);
});

const waitFor = <T,>(fn: () => T | Promise<T>, timeout = 3000) => vi.waitFor(fn, { interval: 5, timeout });
/** How long a caller turn may take to reach the record: generous, since the cases run side by
 * side on a loaded machine, and a turn that comes sooner ends the wait sooner. */
const TURN_MS = 10_000;
/** How long to look for a turn that must not come. Without the guard the same turn is there
 * within half a second. */
const NO_TURN_MS = 600;
const reply = speech(AGENT, 11, 3500);
const replyAudio = resampled(pcm16(reply), RELAY_VOICE_SAMPLE_RATE);
/** The detector, loaded once: calls on one runner share it too, each with a stream of its own. */
let detector: ReturnType<typeof loadSileroVad> | undefined;
const sharedVad = () =>
  (detector ??= loadSileroVad().then((vad) => {
    // Each call listens to it until it ends, and more than ten run at once.
    vad.setMaxListeners(0);
    return vad;
  }));
/** A sound, made once for the calls with the guard and without it. */
const sounds = new Map<string, Int16Array>();
function roomSound(name: string, make: () => Float32Array): Int16Array {
  let sound = sounds.get(name);
  if (!sound) sounds.set(name, (sound = pcm16(make())));
  return sound;
}
/** The caller's own voice, as the phone hears it from their mouth. */
const voice = (words: number, ms: number) => speech(CALLER, words, ms);
const OPENING = voice(21, 1600);
const silence = (ms: number) => new Float32Array((ms * VOICE_RATE) / 1000);
/** The agent's reply coming back through the caller's speaker, 2.5 seconds of it, distorted, and
 * later after an audio route change than before it. */
const echoOf = (seed: number) => returned(reply, 0.5, (ms) => (ms < 800 + seed * 300 ? 110 : 580)).subarray(0, 2.5 * VOICE_RATE);
const scaled = (signal: Float32Array, gain: number) => signal.map((sample) => sample * gain);

type Result = { guard: string; path: string; case: string; kind: "background" | "caller"; stopped: boolean; callerTurns: number; latencyMs: number | null; stoppedByFinal?: boolean };
const results: Result[] = [];

const PATHS = { browser: BROWSER, phone: PHONE };

/** Each case runs with the noise guard turned on, and unset: a call that does not turn it on
 * interrupts as it did before there was one. */
const GUARDS = [
  ["on", { VOICE_NOISE_GUARD: "1" }],
  ["unset", {}],
] as const;

/** The cases of calls that come in on `path`. */
export const noisyCalls = (path: keyof typeof PATHS) => describe("a caller in an office while the agent speaks", () => {
  const participant = PATHS[path];
  let spies: { mockRestore(): void }[] = [];
  beforeAll(async () => {
    initializeLogger({ pretty: false, level: "silent" });
    spies = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    // One call before the timed ones: the first loads the detector and everything a call runs on,
    // and a whole batch waiting on that together falls behind real time on a busy runner.
    await (await setupReply(participant, 1, {})).cleanup();
  }, 60_000);
  afterAll(() => {
    for (const spy of spies) spy.mockRestore();
    if (!process.env.BARGE_IN_REPORT) return;
    const rows = [...results].sort((a, b) => a.guard.localeCompare(b.guard) || a.kind.localeCompare(b.kind) || a.case.localeCompare(b.case) || a.path.localeCompare(b.path));
    process.stdout.write(`\nBARGE_IN_REPORT ${JSON.stringify(rows)}\n`);
  });

  /** A call from `participant` whose caller has spoken at `level`, and whose agent is in the
   * middle of its first reply. */
  async function setupReply(participant: typeof BROWSER | typeof PHONE, level: number, guardEnv: Record<string, string>) {
    const relay = new FakeRelay();
    const runtime = new AgentSiteRuntime(
      (
        <Agent>
          <SystemPrompt>You help callers.</SystemPrompt>
        </Agent>
      ),
    );
    const answer = async () => ({ text: "Let us go through this step by step", toolCalls: [] });
    const session = new AgentSession(runtime, answer, {
      streamLlm: async function* () {
        const response = await answer();
        yield { delta: response.text, text: response.text };
        return response;
      },
    });
    const fake = new stt.testing.FakeSTT();
    const stream = fake.streamCh.next();
    const heard = async (text: string, final = true) => (await stream).value.sendFakeTranscript(text, final);
    const agentVoice = new SilentTTS();
    agentVoice.ms = 3500;
    agentVoice.audio = replyAudio;
    // A plain list, not a `vi.fn`: the suite restores mocks as each test starts, which would wipe
    // the record of a call still running beside it.
    const turns: Parameters<CallReporter["turn"]>[0][] = [];
    const { room } = await openRelayCall(await relay.listen(), "secret-token");
    const started = startVoiceAgent({
      room,
      roomName: "call-1",
      bundle: { runtime, session },
      client: { bind: () => {}, detach: () => {} },
      providers: {
        stt: fake,
        tts: new tts.StreamAdapter(agentVoice, new tokenize.basic.SentenceTokenizer()),
        descriptors: runtime.settings.current(),
      } as unknown as VoiceProviders,
      vad: await sharedVad(),
      env: { VOICE_ENDPOINTING_MIN_MS: "20", VOICE_ENDPOINTING_MAX_MS: "100", ...guardEnv },
      pipeline: { session: (current) => ({ ...current, aecWarmupDuration: null }) },
      reporter: { event: () => {}, turn: (turn) => void turns.push(turn), finish: async () => {}, undelivered: 0 },
    });
    relay.say({ type: "participant_connected", participant });
    await relay.until("listen");
    await relay.microphone(pcm16(scaled(OPENING, level)));
    await heard("How does it work?");
    await relay.microphone(pcm16(silence(400)));
    const handle = await started;
    await waitFor(() => expect(relay.voiceFrames).toBeGreaterThan(0));
    /** What the caller said after the opening, as the call's record has it. */
    const newTurns = () => turns.filter(({ speaker, text }) => speaker === "caller" && text !== "How does it work?").map(({ text }) => text);
    const cleanup = async () => {
      await handle.close();
      await relay.close();
    };
    return { relay, heard, newTurns, cleanup };
  }

  describe.concurrent.each(GUARDS.map(([guard, guardEnv]) => [`${path} call, noise guard ${guard}`, guard, guardEnv] as const))("on a %s", (_label, guard, guardEnv) => {
    const ECHO = "the agent's own voice coming back distorted, 12 dB below, under office noise";
    /** What the microphone picks up while nobody near it speaks, for about four seconds, and
     * whether a speech-to-text would find words in it. */
    const backgrounds: [string, boolean, (seed: number) => Float32Array][] = [
      ["an office: ventilation, keyboards, a knock on the desk", false, (seed) => office(2500, seed)],
      ["a colleague two desks away, 12 dB below the caller", true, (seed) => atLevel(colleague(COLLEAGUES[seed % 4]!, 2500, seed), OPENING, -12)],
      ["a colleague across the room, 18 dB below the caller", true, (seed) => atLevel(colleague(COLLEAGUES[seed % 4]!, 2500, seed), OPENING, -18)],
      ["a room of four people talking, 15 dB below the caller", true, (seed) => atLevel(babble(2500, 4, seed), OPENING, -15)],
      ["an office with a colleague on the phone, 12 dB below", true, (seed) => mixed(office(2500, seed), atLevel(colleague(COLLEAGUES[(seed + 1) % 4]!, 2500, seed + 10), OPENING, -12))],
      [ECHO, true, (seed) => mixed(office(2500, seed + 20), atLevel(echoOf(seed), OPENING, -12))],
    ];

    const guarded = guard === "on";
    // Every kind of room is heard once across the two files (plus echo on both, since the echo
    // guard tells browser and phone calls apart). Without the guard, one room per file suffices.
    const heardHere = (kind: number) =>
      guarded
        ? kind === backgrounds.length - 1 || kind % 2 === (path === "browser" ? 0 : 1)
        : kind === 1;
    const rooms = backgrounds.flatMap(([name, words, make], kind) =>
      heardHere(kind) ? [[`${name} (room ${path === "browser" ? 1 : 2})`, words, make, path === "browser" ? 1 : 2] as const] : [],
    );

    it.concurrent.each(rooms)(
      "plays on through %s, and answers what a speech-to-text wrote down of it only without the guard",
      async (_name, words, make, seed) => {
        const ctx = await setupReply(participant, 1, guardEnv);
        try {
          await ctx.relay.microphone(roomSound(_name, () => make(seed)));
          await ctx.relay.microphone(pcm16(silence(600)));
          // The sound alone.
          const stopped = ctx.relay.count("audio_clear") > 0;
          // What a speech-to-text heard of it, after the sound, a gap and the room: without the
          // guard it reaches the agent, which answers it as a turn; with it, nobody near the
          // phone said it.
          if (words) {
            await ctx.heard("and then we moved the meeting to Thursday");
            await waitFor(() => expect(ctx.newTurns().length).toBeGreaterThan(0), guarded ? NO_TURN_MS : TURN_MS).catch(() => undefined);
          }
          const callerTurns = ctx.newTurns().length;
          const stoppedByFinal = !stopped && ctx.relay.count("audio_clear") > 0;
          results.push({ guard, path, case: _name, kind: "background", stopped, callerTurns, latencyMs: null, stoppedByFinal });
          expect(stopped).toBe(false);
          expect(callerTurns).toBe(words && !guarded ? 1 : 0);
        } finally {
          await ctx.cleanup();
        }
      },
      30_000,
    );

    /** The caller speaks over the reply, from 400 ms into what the microphone sends: at the
     * level they opened the call at, and how much quieter than that they say it. */
    const DROPPED = 10 ** (-5 / 20);
    const everyInterruption: [string, number, Float32Array, (seed: number) => Float32Array, number][] = [
      ["a short stop word", 1, voice(31, 420), () => silence(0), 1],
      ["a sentence", 1, voice(32, 1600), () => silence(0), 1],
      ["a quiet caller's short stop word", 0.5, voice(33, 420), () => silence(0), 1],
      ["a quiet caller's sentence", 0.5, voice(34, 1600), () => silence(0), 1],
      ["a stop word 5 dB quieter than the caller opened with", 1, voice(37, 420), () => silence(0), DROPPED],
      ["a sentence 5 dB quieter than the caller opened with", 1, voice(38, 1600), () => silence(0), DROPPED],
      ["a stop word over keyboards and a colleague 15 dB below", 1, voice(35, 420), (seed) => mixed(office(2500, seed), atLevel(colleague(COLLEAGUES[0]!, 2500, seed), OPENING, -15)), 1],
      ["a sentence over a room of four people 15 dB below", 1, voice(36, 1600), (seed) => atLevel(babble(2500, 4, seed), OPENING, -15), 1],
    ];
    // They come in pairs, a stop word and a sentence: each file takes one of every pair, and as
    // many stop words as sentences.
    const interruptions = guarded
      ? everyInterruption.filter((_, index) => [0, 3].includes(index % 4) === (path === "browser"))
      : everyInterruption.slice(0, 1);

    const DETECTED = ["a stop word 5 dB quieter than the caller opened with", "a stop word over keyboards and a colleague 15 dB below"];

    const onsetMs = 400;
    const interruption = (...[name, level, words, background, drop]: (typeof interruptions)[number]) =>
      roomSound(name, () => {
        const said = scaled(words, level * drop);
        // The words, and the 300 ms a speech-to-text waits after them before its final.
        return mixed(background(7), startingAt(onsetMs, said), silence(onsetMs + (said.length * 1000) / VOICE_RATE + 300));
      });

    // Making a sound holds up every call on this thread, so all of them are made before the first.
    beforeAll(() => {
      for (const [name, , make, seed] of rooms) roomSound(name, () => make(seed));
      for (const said of interruptions) interruption(...said);
    }, 60_000);

    it.concurrent.each(interruptions)(
      "stops for %s, and answers it",
      async (name, level, words, background, drop) => {
        const ctx = await setupReply(participant, level, guardEnv);
        try {
          const spoken = interruption(name, level, words, background, drop);
          const sentAt = performance.now();
          // Either the detector stops the reply while the caller speaks, or the final does.
          await ctx.relay.microphone(spoken);
          const stoppedByDetector = ctx.relay.count("audio_clear") > 0;
          // Not only stop words, which would get through at any level.
          await ctx.heard("stop, that is not right");
          await waitFor(() => expect(ctx.relay.count("audio_clear")).toBeGreaterThan(0), 2000).catch(() => undefined);
          const stopped = ctx.relay.count("audio_clear") > 0;
          const latencyMs = stopped ? Math.round(ctx.relay.receivedAt[ctx.relay.received.findIndex((m) => m.type === "audio_clear")]! - sentAt - onsetMs) : null;
          if (stopped) ctx.relay.say({ type: "playout_cleared", playedMs: 2400 });
          await ctx.relay.microphone(pcm16(silence(600)));
          await waitFor(() => expect(ctx.newTurns().length).toBeGreaterThan(0), TURN_MS).catch(() => undefined);
          const callerTurns = ctx.newTurns().length;
          results.push({ guard, path, case: name, kind: "caller", stopped, callerTurns, latencyMs });
          expect(stopped).toBe(true);
          // The same short word in a quiet room and in a noisy one: neither waits for the transcript.
          if (DETECTED.includes(name)) expect(stoppedByDetector).toBe(true);
          expect(callerTurns).toBe(1);
        } finally {
          await ctx.cleanup();
        }
      },
      30_000,
    );

    // The noise guard does not know what kind of call it is on: one file is enough.
    if (guarded && path === "browser") it.concurrent(
      "stops for a stop word said 13 dB quieter than the caller opened with, and not for a sentence that quiet",
      async () => {
        const ctx = await setupReply(participant, 1, guardEnv);
        try {
          const quietly = (words: number, ms: number) => pcm16(mixed(scaled(voice(words, ms), 10 ** (-13 / 20)), silence(ms + 300)));
          await ctx.relay.microphone(quietly(39, 800));
          await ctx.heard("we moved it to Thursday");
          await ctx.relay.microphone(quietly(40, 420));
          expect(ctx.relay.count("audio_clear")).toBe(0);
          // The reply goes quiet at the first words speech-to-text has of it, and stays quiet until
          // the final cuts it.
          await ctx.heard("Stopp.", false);
          await waitFor(() => expect(ctx.relay.count("audio_clear")).toBeGreaterThan(0), 2000);
          const sent = ctx.relay.voiceFrames;
          await ctx.relay.microphone(pcm16(silence(400)));
          expect(ctx.relay.voiceFrames).toBe(sent);
          await ctx.heard("Stopp.");
          ctx.relay.say({ type: "playout_cleared", playedMs: 2400 });
          await ctx.relay.microphone(pcm16(silence(600)));
          await waitFor(() => expect(ctx.newTurns()).toEqual(["Stopp."]), TURN_MS);
        } finally {
          await ctx.cleanup();
        }
      },
      30_000,
    );
  });
});
