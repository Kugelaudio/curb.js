import { initializeLogger, stt, tokenize, tts, VADEventType, voice as livekitVoice } from "@livekit/agents";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../../../agent-session.js";
import type { CallReporter } from "../../../hosted/call-reporter.js";
import { Agent, AgentSiteRuntime, SystemPrompt, Tool, z } from "../../../index.js";
import type { AgentRunRequest } from "../../../llm/types.js";
import { RELAY_VOICE_SAMPLE_RATE } from "../../../relay-wire.js";
import { BROWSER, FakeRelay, LoudnessVAD, PHONE, SilentTTS, UntimedTTS } from "../../../test-fixtures/relay-voice.js";
import { AGENT, CALLER, mixed, pcm16, resampled, returned, speech, startingAt, VOICE_RATE } from "../../../test-fixtures/synthetic-voice.js";
import type { VoiceProviders } from "../providers.js";
import { openRelayCall } from "../relay-host/relay-call-room.js";
import { startVoiceAgent } from "./host.js";

/**
 * A reply that comes back through the caller's microphone, on LiveKit's real `AgentSession`: what
 * stops it and what is answered. `echo-guard.test.ts` covers when the guard holds speech back;
 * these tests hold the voice session to it.
 */

// LiveKit's real session runs in this file. A promise rejected without a reason fails the whole
// run without naming a test file, so one from this file's worker says where it came from.
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[echo-session.test] unhandled rejection: ${String(reason)}\n`);
});

/**
 * The guard's clock is the microphone audio it has been handed, in milliseconds. It finds an echo
 * by its delay. A busy runner hands it the audio later and later, which on a wall clock is a
 * growing delay that soon passes what the guard looks back. A real microphone's delay holds still.
 */
vi.mock("./echo-guard.js", async (original) => {
  const actual = await original<typeof import("./echo-guard.js")>();
  const createEchoGuard: typeof actual.createEchoGuard = (options) => {
    let heardMs = 0;
    const guard = actual.createEchoGuard({ ...options, now: () => heardMs });
    return {
      ...guard,
      vad: (detector) => {
        const open = detector.stream.bind(detector);
        let microphone = true;
        detector.stream = () => {
          const stream = open();
          // The first stream is the microphone's, as the guard takes it.
          if (!microphone) return stream;
          microphone = false;
          const next = stream.next.bind(stream);
          stream.next = async () => {
            const result = await next();
            // One of these per frame, before the guard listens to it.
            if (!result.done && result.value.type === VADEventType.INFERENCE_DONE) {
              for (const frame of result.value.frames) heardMs += (frame.samplesPerChannel / frame.sampleRate) * 1000;
            }
            return result;
          };
          return stream;
        };
        return guard.vad(detector);
      },
    };
  };
  return { ...actual, createEchoGuard };
});

// How long one step may take. A busy runner reads the audio far behind the real time it plays in,
// so this only stops a step that never happens.
const waitFor = <T,>(fn: () => T | Promise<T>) => vi.waitFor(fn, { interval: 5, timeout: 20_000 });
const reply = speech(AGENT, 11, 5000);
/** From 0.8 s to 2.2 s of the reply, 580 ms after it played. */
const echo = returned(reply, 0.4, () => 580).map((sample, i) => (i >= 0.8 * VOICE_RATE && i < 2.2 * VOICE_RATE ? sample : 0));

/** The track the agent's voice is published on: a LiveKit room's (its sid, or one published when
 * the test says), or the one a relay names in its `joined` message. */
type AgentTrack = string | { joined: string } | { sid: () => string | undefined; published: () => Promise<string | undefined> };

/** A track whose publish resolves only when `publish` is called (with undefined: it failed). */
function latePublishedTrack() {
  let sid: string | undefined;
  let publish!: (sid: string | undefined) => void;
  const published = new Promise<string | undefined>((resolve) => (publish = resolve));
  return {
    track: { sid: () => sid, published: () => (sid ? Promise.resolve(sid) : published) },
    publish: (value: string | undefined) => {
      sid = value;
      publish(value);
    },
  };
}

/** The relay's output, as one that can pause: LiveKit's own room output is, and a relay's is not. */
class PausableOutput extends livekitVoice.AudioOutput {
  readonly calls: string[] = [];
  constructor(private readonly next: livekitVoice.AudioOutput) {
    super(next.sampleRate, next, { pause: true });
  }
  override get canPause() {
    return true;
  }
  override async captureFrame(frame: Parameters<livekitVoice.AudioOutput["captureFrame"]>[0]) {
    await super.captureFrame(frame);
    await this.next.captureFrame(frame);
  }
  override flush() {
    super.flush();
    this.next.flush();
  }
  clearBuffer() {
    this.next.clearBuffer();
  }
  override pause() {
    this.calls.push("pause");
  }
  override resume() {
    this.calls.push("resume");
  }
}

const LOOKUP_LINE = "Let us go through this step by step. One moment while I look that up for you.";

// The calls play in real time, four seconds and more each, and wait longer on a busy runner than
// Vitest's five seconds. What each step may take is `waitFor`'s limit.
describe("a reply that comes back through the caller's microphone", { timeout: 60_000 }, () => {
  let spies: { mockRestore(): void }[] = [];
  beforeAll(() => {
    initializeLogger({ pretty: false, level: "silent" });
    spies = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  });
  afterAll(() => {
    for (const spy of spies) spy.mockRestore();
  });

  /** A call whose voice session is starting, or has failed to when `failStart` is given. */
  async function startCall(info: Record<string, unknown> = {}, failStart?: Error, features?: string[], track?: AgentTrack, wordsTimed = true, pausable = false, noiseGuard = false, lookup?: Promise<{ ok: true }>) {
    const relay = new FakeRelay(features, typeof track === "object" && "joined" in track ? track.joined : undefined);
    const requests: AgentRunRequest[] = [];
    const runtime = new AgentSiteRuntime(
      (
        <Agent>
          <SystemPrompt>You help callers.</SystemPrompt>
          {lookup && <Tool name="look_up" description="Looks the booking up." schema={z.object({})} onSubmit={() => lookup} />}
        </Agent>
      ),
    );
    runtime.info.set(info);
    const answer = async (request: AgentRunRequest) => {
      requests.push(request);
      const toolCalls = lookup && requests.length === 1 ? [{ id: "call-1", name: "look_up", input: {} }] : [];
      // Before a tool call the newest sentence is dropped, and the voice lets one go only once the next
      // starts: with a third sentence, the first plays while the tool runs.
      return { text: lookup ? `${LOOKUP_LINE} Right.` : "Let us go through this step by step", toolCalls };
    };
    const session = new AgentSession(runtime, answer, {
      streamLlm: async function* (request) {
        const response = await answer(request);
        yield { delta: response.text, text: response.text };
        return response;
      },
    });
    const fake = new stt.testing.FakeSTT();
    const stream = fake.streamCh.next();
    const heard = async (text: string) => (await stream).value.sendFakeTranscript(text, true);
    const voice = new SilentTTS();
    voice.ms = 5000;
    voice.audio = resampled(pcm16(reply), RELAY_VOICE_SAMPLE_RATE);
    // Plain lists, not `vi.fn` history: `restoreMocks` clears that when a concurrent test ends.
    const turns: Parameters<CallReporter["turn"]>[] = [];
    const turn: CallReporter["turn"] = (...args) => void turns.push(args);
    const { room } = await openRelayCall(await relay.listen(), "secret-token");
    if (failStart) vi.spyOn(room, "startSession").mockRejectedValue(failStart);
    let output: PausableOutput | null = null;
    if (pausable) {
      const startSession = room.startSession.bind(room);
      room.startSession = async (...args) => {
        await startSession(...args);
        const { session: started } = args[0];
        output = new PausableOutput(started.output.audio!);
        started.output.audio = output;
      };
    }
    // A LiveKit room names the track it publishes the agent's voice on; the relay's own answer stands otherwise.
    if (typeof track === "string") {
      room.agentAudioTrackSid = () => track;
      room.agentAudioTrackPublished = async () => track;
    } else if (track && "sid" in track) {
      room.agentAudioTrackSid = track.sid;
      room.agentAudioTrackPublished = track.published;
    }
    const reported: Parameters<CallReporter["event"]>[] = [];
    const event: CallReporter["event"] = (...args) => void reported.push(args);
    let voiceSession: livekitVoice.AgentSession | null = null;
    const started = startVoiceAgent({
      room,
      roomName: "call-1",
      noiseGuard,
      bundle: { runtime, session },
      client: { bind: () => {}, detach: () => {} },
      providers: {
        stt: fake,
        tts: new (wordsTimed ? tts.StreamAdapter : UntimedTTS)(voice, new tokenize.basic.SentenceTokenizer()),
        descriptors: runtime.settings.current(),
      } as unknown as VoiceProviders,
      vad: new LoudnessVAD(),
      env: { VOICE_ENDPOINTING_MIN_MS: "20", VOICE_ENDPOINTING_MAX_MS: "100" },
      // LiveKit hears no interruption in the first three seconds a call's agent speaks.
      pipeline: {
        session: (current) => ({ ...current, aecWarmupDuration: null }),
        onSession: ({ session }) => void (voiceSession = session),
      },
      reporter: { event, turn, finish: async () => {}, undelivered: 0 },
    });
    const events = (name: string) => reported.filter(([kind]) => kind === name).map(([, payload]) => payload);
    const order = () => reported.map(([kind]) => kind);
    return { relay, requests, heard, voice, turns, curb: session, started, events, order, session: () => voiceSession!, output: () => output! };
  }

  /** A call from `participant` whose agent is in the middle of its first reply. */
  async function setupReply(
    participant: typeof BROWSER | typeof PHONE,
    info: Record<string, unknown> = {},
    features?: string[],
    track?: AgentTrack,
    wordsTimed = true,
    pausable = false,
    noiseGuard = false,
  ) {
    const call = await startCall(info, undefined, features, track, wordsTimed, pausable, noiseGuard);
    const { relay, heard, turns } = call;
    relay.say({ type: "participant_connected", participant });
    await relay.until("listen");
    // Keep the opening on the same clock as the reply. The accelerated
    // audio helper can put the microphone ahead of the session clock.
    await relay.microphone(new Int16Array(0.16 * VOICE_RATE).fill(8000));
    await heard("How does it work?");
    await relay.microphone(new Int16Array(0.2 * VOICE_RATE));
    const handle = await call.started;
    await waitFor(() => expect(relay.voiceFrames).toBeGreaterThan(0));
    const callerTurns = () => turns.filter(([{ speaker }]) => speaker === "caller").map(([{ text }]) => text);
    const cleanup = async () => {
      await handle.close();
      await relay.close();
    };
    return { relay, requests: call.requests, heard, callerTurns, events: call.events, order: call.order, session: call.session, output: call.output, cleanup };
  }

  it.concurrent("plays on, and the echo is not a turn", async () => {
    const ctx = await setupReply(BROWSER);
    try {
      // What a held reply had not played yet cannot come back: the echo ends one delay later.
      const speaking = ctx.relay.microphone(pcm16(echo.map((sample, i) => (i < 1.4 * VOICE_RATE ? sample : 0)), 0, 2600));
      // Held at its first sound, since this echo is later than cancellation reaches: the relay
      // answers at once, and the reply is sent again from there. Nothing is cut.
      await waitFor(() => expect(ctx.relay.count("audio_clear")).toBe(1));
      const sent = ctx.relay.voiceFrames;
      ctx.relay.say({ type: "playout_cleared", playedMs: 800 });
      await speaking;
      await ctx.heard("step by step");
      await ctx.relay.microphone(new Int16Array(0.4 * VOICE_RATE));
      expect(ctx.relay.count("audio_clear")).toBe(1);
      await waitFor(() => expect(ctx.relay.voiceFrames).toBeGreaterThan(sent));
      expect(ctx.events("voice_reply_interrupted")).toEqual([]);
      expect(ctx.requests).toHaveLength(1);
      expect(ctx.callerTurns()).toEqual(["How does it work?"]);
    } finally {
      await ctx.cleanup();
    }
  });

  it.concurrent("stops for a caller who says the same words over it, and answers them", async () => {
    const ctx = await setupReply(BROWSER);
    try {
      const caller = startingAt(1600, speech(CALLER, 11, 1000), 0.4);
      await ctx.relay.microphone(pcm16(mixed(echo.subarray(0, 2 * VOICE_RATE), caller)));
      // A slow runner lets the hold run out before the cut, which then sends a second
      // `audio_clear`. A relay answers each one, and a cut nobody answers counts as played.
      let answered = 0;
      await waitFor(() => {
        for (; answered < ctx.relay.count("audio_clear"); answered += 1) ctx.relay.say({ type: "playout_cleared", playedMs: 2200 });
        expect(ctx.events("voice_reply_interrupted")).toEqual([expect.objectContaining({ cause: "caller_speech" })]);
      });
      // Only now: words heard while the reply still plays uncut are not a turn.
      await ctx.heard("step by step");
      await ctx.relay.microphone(new Int16Array(0.4 * VOICE_RATE));
      await waitFor(() => expect(ctx.requests).toHaveLength(2));
      expect(ctx.callerTurns()).toEqual(["How does it work?", "step by step"]);
    } finally {
      await ctx.cleanup();
    }
  });

  it.concurrent.each([
    ["the phone line is in the call", PHONE, {}],
    ["the host says it is a phone call", BROWSER, { "call.channel": "phone" }],
  ] as const)("treats a phone call as it always did when %s", async (_, participant, info) => {
    const ctx = await setupReply(participant, info);
    try {
      await ctx.relay.microphone(pcm16(echo, 0, 2600));
      await waitFor(() => expect(ctx.relay.count("audio_clear")).toBe(1));
      ctx.relay.say({ type: "playout_cleared", playedMs: 2200 });
      await ctx.heard("step by step");
      await ctx.relay.microphone(new Int16Array(0.4 * VOICE_RATE));
      await waitFor(() => expect(ctx.callerTurns()).toEqual(["How does it work?", "step by step"]));
    } finally {
      await ctx.cleanup();
    }
  });
  it.concurrent("tells the model the caller heard none of a reply their next words replaced before it played", async () => {
    const call = await startCall();
    const { relay, requests, heard } = call;
    let release!: () => void;
    call.voice.hold = new Promise((resolve) => (release = resolve));
    relay.say({ type: "participant_connected", participant: PHONE });
    await relay.until("listen");
    const say = async (text: string) => {
      await relay.microphone(new Int16Array(0.16 * VOICE_RATE).fill(8000));
      await heard(text);
      await relay.microphone(new Int16Array(0.2 * VOICE_RATE));
    };
    await say("Eight of us tomorrow at seven.");
    const handle = await call.started;
    try {
      await waitFor(() => expect(requests).toHaveLength(1));
      // The second sentence of the same thought arrives before a sound of the answer.
      await say("It is a birthday.");
      await waitFor(() => expect(requests).toHaveLength(2));
      expect(relay.voiceFrames).toBe(0);
      expect(requests[1]!.messages.filter((message) => message.role === "assistant")).toEqual([
        expect.objectContaining({
          content: "",
          interruption: expect.objectContaining({ spokenText: "", unspokenText: "Let us go through this step by step" }),
        }),
      ]);
      // The answer to the second sentence plays, so the turn after it finds it said.
      release();
      call.voice.hold = null;
      await waitFor(() => expect(relay.voiceFrames).toBeGreaterThan(0));
      relay.say({ type: "playout_done", playedMs: 200 });
      await waitFor(() => expect(relay.received.filter((message) => message.type === "agent_state").at(-1)).toMatchObject({ state: "listening" }));
      await say("Yes please.");
      await waitFor(() => expect(requests).toHaveLength(3));
      expect(requests[2]!.messages.filter((message) => message.role === "assistant").at(-1)).toMatchObject({
        content: "Let us go through this step by step",
      });
    } finally {
      release();
      await handle.close();
      await relay.close();
    }
  });

  it.concurrent("keeps a line the caller heard when a reply still waiting behind a slow tool is replaced", async () => {
    let found!: () => void;
    const lookup = new Promise<{ ok: true }>((resolve) => (found = () => resolve({ ok: true })));
    const call = await startCall({}, undefined, undefined, undefined, true, false, false, lookup);
    const { relay, requests, heard, curb } = call;
    let turnsAsked = 0;
    const run = curb.runTurnStream.bind(curb);
    curb.runTurnStream = (...args) => {
      turnsAsked += 1;
      return run(...args);
    };
    relay.say({ type: "participant_connected", participant: PHONE });
    await relay.until("listen");
    const say = async (text: string) => {
      await relay.microphone(new Int16Array(0.16 * VOICE_RATE).fill(8000));
      await heard(text);
      await relay.microphone(new Int16Array(0.2 * VOICE_RATE));
    };
    await say("Look up my booking.");
    const handle = await call.started;
    try {
      await waitFor(() => expect(relay.voiceFrames).toBeGreaterThan(0));
      // Both arrive while the tool is pending: the first one's reply waits its turn and is then dropped unrun.
      await say("Okay.");
      await waitFor(() => expect(turnsAsked).toBe(2));
      await say("Take your time.");
      await waitFor(() => expect(turnsAsked).toBe(3));
      found();
      await waitFor(() => expect(requests).toHaveLength(2));
      const [first] = requests[1]!.messages.filter((message) => message.role === "assistant");
      expect(first).toMatchObject({ content: LOOKUP_LINE });
      expect(first).not.toHaveProperty("interruption");
    } finally {
      found();
      await handle.close();
      await relay.close();
    }
  });

  describe("what stops a reply, and what the call's record says", () => {
    /** Speech the loudness detector hears for `ms`, then 0.6 s of silence. */
    const loud = (ms: number) => {
      const samples = new Int16Array(((ms + 600) / 1000) * VOICE_RATE);
      samples.fill(8000, 0, (ms / 1000) * VOICE_RATE);
      return samples;
    };

    it.concurrent("plays on through a burst shorter than 224 ms, and stops for speech that lasts longer", async () => {
      const ctx = await setupReply(PHONE);
      try {
        // A door, a cough, a word from across the room: six detector frames.
        await ctx.relay.microphone(loud(192));
        expect(ctx.relay.count("audio_clear")).toBe(0);
        // The caller speaks over the reply: 400 ms is enough here, and LiveKit's own default
        // would have let it play on until 500 ms.
        await ctx.relay.microphone(loud(400));
        await waitFor(() => expect(ctx.relay.count("audio_clear")).toBe(1));
        ctx.relay.say({ type: "playout_cleared", playedMs: 2400 });
        const [{ replyId }] = ctx.events("voice_reply_audio_started") as [{ replyId: string }];
        await waitFor(() => expect(ctx.events("voice_reply_interrupted")).toEqual([{ replyId, cause: "caller_speech" }]));
      } finally {
        await ctx.cleanup();
      }
    });

    it.concurrent("says interruption is ready once the session runs, and nothing of an interrupted reply when it played to its end", async () => {
      const ctx = await setupReply(PHONE);
      try {
        expect(ctx.events("voice_barge_in_ready")).toEqual([{ mode: "vad", minSpeechMs: 224, noiseGuard: false }]);
        ctx.relay.say({ type: "playout_done", playedMs: 5000 });
        await waitFor(() => expect(ctx.requests).toHaveLength(1));
        await waitFor(() =>
          expect(ctx.relay.received.filter((message) => message.type === "agent_state").at(-1)).toMatchObject({ state: "listening" }),
        );
        expect(ctx.events("voice_reply_interrupted")).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    describe("on a call with the noise guard on", () => {
      const setupGuarded = () => setupReply(PHONE, {}, undefined, undefined, true, false, true);
      /** `loud` is -12.2 dBFS, and the threshold -21. */
      const measured = { speechDbfs: expect.closeTo(-12.2, 0), thresholdDbfs: -21 };
      const unmeasured = { speechDbfs: null, thresholdDbfs: -21 };

      it.concurrent("records that it is on, and what it measured over the reply that was cut", async () => {
        const ctx = await setupGuarded();
        try {
          expect(ctx.events("voice_barge_in_ready")).toEqual([{ mode: "vad", minSpeechMs: 224, noiseGuard: true }]);
          const [{ replyId }] = ctx.events("voice_reply_audio_started") as [{ replyId: string }];
          await ctx.relay.microphone(loud(400));
          await waitFor(() => expect(ctx.relay.count("audio_clear")).toBe(1));
          ctx.relay.say({ type: "playout_cleared", playedMs: 2400 });
          await waitFor(() =>
            expect(ctx.events("voice_reply_interrupted")).toEqual([{ replyId, cause: "caller_speech", noiseGuard: measured }]),
          );
          // The next reply is measured on its own: nobody speaks over it before the hang-up.
          await ctx.heard("Stop.");
          await waitFor(() => expect(ctx.events("voice_reply_audio_started")).toHaveLength(2));
          ctx.relay.say({ type: "participant_disconnected", identity: PHONE.identity });
          await waitFor(() =>
            expect(ctx.events("voice_reply_interrupted").at(1)).toEqual({ replyId: null, cause: "call_ended", noiseGuard: unmeasured }),
          );
        } finally {
          await ctx.cleanup();
        }
      });

      it.concurrent("records what it measured when the cut has no name yet", async () => {
        const ctx = await setupGuarded();
        try {
          await ctx.relay.microphone(loud(400));
          await waitFor(() => expect(ctx.relay.count("audio_clear")).toBe(1));
          ctx.relay.say({ type: "participant_disconnected", identity: PHONE.identity });
          await waitFor(() =>
            expect(ctx.events("voice_reply_interrupted")).toEqual([{ replyId: null, cause: "caller_speech", noiseGuard: measured }]),
          );
        } finally {
          await ctx.cleanup();
        }
      });

      it.concurrent("records no level for a cut of audio that had already played", async () => {
        const ctx = await setupGuarded();
        try {
          const states: string[] = [];
          ctx.session().on(livekitVoice.AgentSessionEventTypes.UserStateChanged, ({ newState }) => void states.push(newState));
          // Too short to stop the reply, long enough to be measured.
          await ctx.relay.microphone(loud(192));
          // The reply must still be playing when the burst is heard, however late that is.
          await waitFor(() => expect(states).toEqual(["speaking", "listening"]));
          expect(ctx.relay.count("audio_clear")).toBe(0);
          ctx.relay.say({ type: "playout_done", playedMs: 5000 });
          await waitFor(() => expect(ctx.requests).toHaveLength(1));
          await ctx.heard("And then?");
          await waitFor(() =>
            expect(ctx.events("voice_reply_interrupted")).toEqual([{ replyId: null, cause: "caller_speech", noiseGuard: unmeasured }]),
          );
        } finally {
          await ctx.cleanup();
        }
      });
    });

    it.concurrent("records each false interruption and whether the reply played on", async () => {
      const ctx = await setupReply(PHONE);
      try {
        const session = ctx.session();
        session.emit(livekitVoice.AgentSessionEventTypes.AgentFalseInterruption, { type: "agent_false_interruption", resumed: true, createdAt: Date.now() });
        session.emit(livekitVoice.AgentSessionEventTypes.AgentFalseInterruption, { type: "agent_false_interruption", resumed: false, createdAt: Date.now() });
        // A relayed call's voice cannot pause, so no reply was held when these came.
        expect(ctx.events("voice_false_interruption")).toEqual([
          { resumed: true, replyId: null },
          { resumed: false, replyId: null },
        ]);
      } finally {
        await ctx.cleanup();
      }
    });

    it.concurrent("names the reply on the relay before its first frame, and the interruption by the same name", async () => {
      const ctx = await setupReply(PHONE, {}, ["reply_audio"]);
      try {
        const started = ctx.events("voice_reply_audio_started") as { replyId: string; speechId: string }[];
        expect(started).toHaveLength(1);
        const [{ replyId, speechId }] = started;
        expect(replyId).toBe(speechId);
        expect(replyId).toMatch(/^speech_/);
        expect(ctx.relay.received.filter((message) => message.type === "reply_audio")).toEqual([{ type: "reply_audio", replyId }]);
        expect(ctx.relay.sequence.indexOf("reply_audio")).toBe(ctx.relay.sequence.indexOf("voice") - 1);
        await ctx.relay.microphone(loud(400));
        await waitFor(() => expect(ctx.relay.count("audio_clear")).toBe(1));
        ctx.relay.say({ type: "playout_cleared", playedMs: 2400 });
        await waitFor(() => expect(ctx.events("voice_reply_interrupted")).toEqual([{ replyId, cause: "caller_speech" }]));
      } finally {
        await ctx.cleanup();
      }
    });

    it.concurrent("names each reply its own way, and none of them on a relay that did not ask", async () => {
      const ctx = await setupReply(PHONE);
      try {
        ctx.relay.say({ type: "playout_done", playedMs: 5000 });
        await waitFor(() => expect(ctx.requests).toHaveLength(1));
        await ctx.heard("And then?");
        await ctx.relay.microphone(loud(300));
        await waitFor(() => expect(ctx.events("voice_reply_audio_started")).toHaveLength(2));
        const ids = (ctx.events("voice_reply_audio_started") as { replyId: string }[]).map((s) => s.replyId);
        expect(new Set(ids).size).toBe(2);
        expect(ctx.relay.count("reply_audio")).toBe(0);
        // Nor did the relay name the track it publishes the voice on.
        expect(ctx.events("voice_reply_track")).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    it.concurrent.each([
      ["a LiveKit room publishes", "TR_agent_voice"],
      ["a relay names when it joins", { joined: "TR_agent_voice" }],
    ] as const)("binds each reply to the track %s, and the cut one's interruption to it", async (_, track) => {
      const ctx = await setupReply(PHONE, {}, undefined, track);
      try {
        // The first reply plays to its end; the caller speaks over the second.
        ctx.relay.say({ type: "playout_done", playedMs: 5000 });
        await waitFor(() => expect(ctx.requests).toHaveLength(1));
        await ctx.heard("And then?");
        await ctx.relay.microphone(loud(300));
        await waitFor(() => expect(ctx.events("voice_reply_audio_started")).toHaveLength(2));
        const [first, second] = (ctx.events("voice_reply_audio_started") as { replyId: string }[]).map((s) => s.replyId);
        expect(first).not.toBe(second);
        expect(ctx.events("voice_reply_track")).toEqual([
          { replyId: first, trackSid: "TR_agent_voice" },
          { replyId: second, trackSid: "TR_agent_voice" },
        ]);
        // Each binding follows its reply's start at once, before any other event.
        const order = ctx.order();
        const starts = order.flatMap((kind, i) => (kind === "voice_reply_audio_started" ? [i] : []));
        for (const at of starts) expect(order[at + 1]).toBe("voice_reply_track");
        // The caller's next turn ends the first reply's turn after all of its audio played.
        await waitFor(() => expect(ctx.events("voice_reply_interrupted")).toEqual([{ replyId: null, cause: "caller_speech" }]));
        // The second reply is still playing: the relay has not reported its playout.
        await ctx.relay.microphone(loud(400));
        await waitFor(() => expect(ctx.relay.count("audio_clear")).toBe(2));
        ctx.relay.say({ type: "playout_cleared", playedMs: 1200 });
        await waitFor(() =>
          expect(ctx.events("voice_reply_interrupted")).toEqual([
            { replyId: null, cause: "caller_speech" },
            { replyId: second, cause: "caller_speech" },
          ]),
        );
      } finally {
        await ctx.cleanup();
      }
    });

    /** The reply that is playing, by the name its audio started under. */
    const playing = (ctx: Awaited<ReturnType<typeof setupReply>>) => (ctx.events("voice_reply_audio_started") as { replyId: string }[])[0]!.replyId;

    it.concurrent.each([
      // LiveKit commits the reply before the relay can say where it stopped, so its ID is not known.
      ["the caller hangs up", false, (ctx) => ctx.relay.say({ type: "participant_disconnected", identity: PHONE.identity })],
      ["the room is lost", true, (ctx) => ctx.relay.say({ type: "room_lost", reason: "room deleted" })],
      ["the host ends the call", true, (ctx) => void ctx.cleanup()],
    ] as [string, boolean, (ctx: Awaited<ReturnType<typeof setupReply>>) => void][])(
      "says the call ended, not that the caller spoke, when %s during a reply",
      async (_, named, end) => {
        const ctx = await setupReply(PHONE);
        try {
          const cut = [{ replyId: named ? playing(ctx) : null, cause: "call_ended" }];
          end(ctx);
          await waitFor(() => expect(ctx.events("voice_reply_interrupted")).toEqual(cut));
          await ctx.cleanup();
          expect(ctx.events("voice_reply_interrupted")).toEqual(cut);
        } finally {
          await ctx.cleanup();
        }
      },
    );

    it.concurrent("still says the caller spoke over a reply when they hang up before its cut has a name", async () => {
      const ctx = await setupReply(PHONE);
      try {
        await ctx.relay.microphone(loud(400));
        await waitFor(() => expect(ctx.relay.count("audio_clear")).toBe(1));
        // The relay has not said where the reply stopped, and now never does.
        expect(ctx.events("voice_reply_interrupted")).toEqual([]);
        ctx.relay.say({ type: "participant_disconnected", identity: PHONE.identity });
        await waitFor(() => expect(ctx.events("voice_reply_interrupted")).toEqual([{ replyId: null, cause: "caller_speech" }]));
      } finally {
        await ctx.cleanup();
      }
    });

    describe("on an output that pauses for the caller's voice, as a LiveKit room's does", () => {
      const hangUp = (ctx: Awaited<ReturnType<typeof setupReply>>) => ctx.relay.say({ type: "participant_disconnected", identity: PHONE.identity });
      const type = (ctx: Awaited<ReturnType<typeof setupReply>>) => ctx.relay.say({ type: "typed_text", text: "Never mind" });
      /** A call whose reply the caller has just spoken over, with none of it transcribed. */
      const setupPaused = async () => {
        const ctx = await setupReply(PHONE, {}, undefined, undefined, true, true);
        const before = ctx.output().calls.length;
        await ctx.relay.microphone(loud(400).subarray(0, 0.4 * VOICE_RATE));
        await waitFor(() => expect(ctx.output().calls.slice(before)).toContain("pause"));
        expect(ctx.relay.count("audio_clear")).toBe(0);
        expect(ctx.events("voice_reply_interrupted")).toEqual([]);
        return ctx;
      };
      const causes = (ctx: Awaited<ReturnType<typeof setupReply>>) =>
        (ctx.events("voice_reply_interrupted") as { cause: string }[]).map(({ cause }) => cause);

      // Disconnect paths (room_lost, host cleanup) are covered directly above; here cover both
      // distinct pause-interruption paths: call disconnect and typed message.
      it.concurrent.each([
        ["they hang up", hangUp],
        ["a typed message comes", type],
      ] as [string, (ctx: Awaited<ReturnType<typeof setupReply>>) => void][])(
        "says the caller spoke over the reply when %s during the pause",
        async (_, end) => {
          const ctx = await setupPaused();
          try {
            end(ctx);
            if (end === type) {
              await ctx.relay.until("audio_clear");
              ctx.relay.say({ type: "playout_cleared", playedMs: 800 });
            }
            await waitFor(() => expect(causes(ctx)).toEqual(["caller_speech"]));
          } finally {
            await ctx.cleanup();
          }
        },
      );

      it.concurrent.each([
        ["the call ended", "they hang up", hangUp, "call_ended"],
        ["something else stopped it", "a typed message comes", type, "other"],
      ] as const)("says %s when the reply had played on before %s", async (_, __, end, cause) => {
        const ctx = await setupPaused();
        try {
          await ctx.relay.microphone(new Int16Array(0.6 * VOICE_RATE));
          await waitFor(() => expect(ctx.events("voice_false_interruption")).toEqual([{ resumed: true, replyId: playing(ctx) }]));
          end(ctx);
          if (end === type) {
            await ctx.relay.until("audio_clear");
            ctx.relay.say({ type: "playout_cleared", playedMs: 800 });
          }
          await waitFor(() => expect(causes(ctx)).toEqual([cause]));
        } finally {
          await ctx.cleanup();
        }
      });
    });

    it.concurrent("records the barge-in and the hang-up during the next reply as what each was", async () => {
      const ctx = await setupReply(PHONE);
      try {
        const replyId = playing(ctx);
        await ctx.relay.microphone(loud(400));
        await waitFor(() => expect(ctx.relay.count("audio_clear")).toBe(1));
        ctx.relay.say({ type: "playout_cleared", playedMs: 2400 });
        await ctx.heard("Stop.");
        await waitFor(() => expect(ctx.events("voice_reply_audio_started")).toHaveLength(2));
        ctx.relay.say({ type: "participant_disconnected", identity: PHONE.identity });
        await waitFor(() =>
          expect(ctx.events("voice_reply_interrupted")).toEqual([
            { replyId, cause: "caller_speech" },
            { replyId: null, cause: "call_ended" },
          ]),
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it.concurrent("says neither when a typed message stops the reply", async () => {
      const ctx = await setupReply(PHONE);
      try {
        ctx.relay.say({ type: "typed_text", text: "Never mind" });
        await ctx.relay.until("audio_clear");
        ctx.relay.say({ type: "playout_cleared", playedMs: 800 });
        await waitFor(() => expect(ctx.events("voice_reply_interrupted")).toEqual([{ replyId: playing(ctx), cause: "other" }]));
      } finally {
        await ctx.cleanup();
      }
    });

    it.concurrent("names a reply cut before the timing of its first words arrived, once", async () => {
      const ctx = await setupReply(PHONE, {}, undefined, { joined: "TR_agent_voice" }, false);
      try {
        const [{ replyId }] = ctx.events("voice_reply_audio_started") as [{ replyId: string }];
        await ctx.relay.microphone(loud(400));
        await waitFor(() => expect(ctx.relay.count("audio_clear")).toBe(1));
        ctx.relay.say({ type: "playout_cleared", playedMs: 800 });
        await waitFor(() => expect(ctx.events("voice_reply_interrupted")).toEqual([{ replyId, cause: "caller_speech" }]));
        // The caller's words get their answer, and the cut stays reported once.
        await ctx.heard("Stop.");
        await waitFor(() => expect(ctx.events("voice_reply_audio_started")).toHaveLength(2));
        expect(ctx.events("voice_reply_interrupted")).toEqual([{ replyId, cause: "caller_speech" }]);
        expect(ctx.events("voice_reply_track")[0]).toEqual({ replyId, trackSid: "TR_agent_voice" });
      } finally {
        await ctx.cleanup();
      }
    });

    it.concurrent("binds replies that start before the track is published once it is, in reply order", async () => {
      const late = latePublishedTrack();
      const ctx = await setupReply(PHONE, {}, undefined, late.track);
      try {
        // Both replies start while the track is still being published.
        ctx.relay.say({ type: "playout_done", playedMs: 5000 });
        await waitFor(() => expect(ctx.requests).toHaveLength(1));
        await ctx.heard("And then?");
        await waitFor(() => expect(ctx.events("voice_reply_audio_started")).toHaveLength(2));
        const [first, second] = (ctx.events("voice_reply_audio_started") as { replyId: string }[]).map((s) => s.replyId);
        expect(ctx.events("voice_reply_track")).toEqual([]);

        late.publish("TR_late");
        await waitFor(() =>
          expect(ctx.events("voice_reply_track")).toEqual([
            { replyId: first, trackSid: "TR_late" },
            { replyId: second, trackSid: "TR_late" },
          ]),
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it.concurrent("binds nothing, and the call goes on and closes, when the track is never published", async () => {
      const late = latePublishedTrack();
      const ctx = await setupReply(PHONE, {}, undefined, late.track);
      try {
        await waitFor(() => expect(ctx.events("voice_reply_audio_started")).toHaveLength(1));
        late.publish(undefined);
        ctx.relay.say({ type: "playout_done", playedMs: 5000 });
        await waitFor(() => expect(ctx.requests).toHaveLength(1));
        await ctx.heard("And then?");
        await waitFor(() => expect(ctx.events("voice_reply_audio_started")).toHaveLength(2));
        expect(ctx.events("voice_reply_track")).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    it.concurrent("never says interruption is ready on a call whose session failed to start", async () => {
      const failed = new Error("the room refused the session");
      const call = await startCall({}, failed);
      try {
        await expect(call.started).rejects.toBe(failed);
        expect(call.events("voice_barge_in_ready")).toEqual([]);
      } finally {
        await call.relay.close();
      }
    });
  });
});
