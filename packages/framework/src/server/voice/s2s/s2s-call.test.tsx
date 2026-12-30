import { initializeLogger } from "@livekit/agents";
import type { AudioFrame } from "@livekit/rtc-node";
import { trace } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { useState } from "react";
import { afterAll, beforeAll, describe, expect, it, vi, type TestContext } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { AgentSession } from "../../../agent-session.js";
import { Agent, Instruction, Skill, Skills, SystemPrompt, Tool } from "../../../components.js";
import type { CallReporter } from "../../../hosted/call-reporter.js";
import { openai, type S2sDescriptor, type TtsDescriptor } from "../../../providers.js";
import { agentAppElement, type AgentRoute } from "../../../routing.js";
import { AgentSiteRuntime } from "../../../runtime.js";
import { startFakeLiveModel } from "../../../test-fixtures/fake-live-model.js";
import { startFakeRealtimeModel } from "../../../test-fixtures/fake-realtime-model.js";
import type { VoiceCallRoom } from "../call-room.js";
import { startVoiceAgent } from "../livekit-host/host.js";
import { PageAudioInput, PageAudioOutput } from "../local-host/local-call-room.js";
import { createSynchronizer } from "../local-host/synchronizer.js";
import { TRANSFER_AUDIO_SAMPLE_RATE, type TransferAudioSink } from "../livekit-host/transfer-audio.js";
import { fallbackReplies } from "../../../llm/localized.js";
import { appendPieces } from "./back-office.js";
import { RECORDED_LINE_SAMPLE_RATE, recordedLine } from "./recorded-line.js";

/**
 * A call on `<Agent s2s>`, through the real voice host, LiveKit's `GPTLiveModel` and Curb's real
 * session, on the local call's audio sinks. Only the model, the page and `llm` are fakes.
 */

function fakePage() {
  let startedAt = 0;
  let bytes = 0;
  const box: { output: PageAudioOutput | null; input: PageAudioInput | null } = { output: null, input: null };
  const send = (message: unknown) => {
    if (Buffer.isBuffer(message)) {
      startedAt ||= Date.now();
      bytes += message.length;
      return;
    }
    const finish = (type: string, playedMs: number, delay: number) =>
      setTimeout(() => {
        startedAt = 0;
        bytes = 0;
        box.output?.report({ type, playedMs } as never);
      }, delay);
    const kind = (message as { type: string }).type;
    if (kind === "audio_flush") {
      const ms = bytes / 48;
      finish("playout_finished", ms, Math.min(10, Math.max(0, ms - (Date.now() - startedAt))));
    }
    if (kind === "audio_clear") finish("playout_cleared", Date.now() - startedAt, 2);
  };
  box.output = new PageAudioOutput(send as never);
  return box;
}

/** What one test opened and the tools its call ran. Each test has its own, so the tests can run side
 * by side: most of their time is the call's own waits (quiet spells, check-ins, retries). */
type TestScope = { open: Array<() => Promise<void>>; ran: string[] };
const scopes = new AsyncLocalStorage<TestScope>();
// Vitest clears every mock's history before each test (clearMocks), which in concurrent tests empties
// the mocks of the tests still running. Every mock here is made for one call, so nothing needs it.
vi.setConfig({ clearMocks: false });
function scope(): TestScope {
  const current = scopes.getStore();
  if (!current) throw new Error("a call outside a test's scope");
  return current;
}
/** A test in a scope of its own. What it opened closes when it ends, newest first (the call hangs
 * up before its model goes away), in the test's own onTestFinished: that runs with its own timeout,
 * and also after a test that timed out, before the next test of the file starts. */
function scoped(fn: () => Promise<void>) {
  return async ({ onTestFinished }: TestContext) => {
    const own: TestScope = { open: [], ran: [] };
    let finished = false;
    // A test that timed out keeps running; what it opens after that closes at once.
    own.open.push = (...cleanups) => {
      if (finished) for (const cleanup of cleanups) void cleanup();
      else Array.prototype.push.apply(own.open, cleanups);
      return own.open.length;
    };
    onTestFinished(async () => {
      finished = true;
      for (const cleanup of own.open.splice(0).reverse()) await cleanup();
    });
    await scopes.run(own, fn);
  };
}
/** Side by side with the others in its block (at most vitest's maxConcurrency at once). */
const callIt = (name: string, fn: () => Promise<void>) => it.concurrent(name, scoped(fn));
/** On its own: it changes something every call shares, the process's environment or the global
 * tracer provider. */
const aloneIt = (name: string, fn: () => Promise<void>) => it(name, scoped(fn));

function ReportClaim() {
  const [verified, setVerified] = useState(false);
  return (
    <>
      {verified ? "The policy is verified." : "No policy is verified."}
      <Tool
        name="verify_policy"
        description="Check the policy."
        schema={z.object({ policy: z.string() })}
        onSubmit={({ policy }) => {
          scope().ran.push(`verify_policy ${policy}`);
          setVerified(true);
          return { ok: true, message: "Verified." };
        }}
      />
      {verified ? (
        <Tool
          name="book_meeting"
          description="Book the slot."
          schema={z.object({ slot: z.string() })}
          confirm={({ slot }) => `Book ${slot}: is that right?`}
          onSubmit={({ slot }) => {
            scope().ran.push(`book_meeting ${slot}`);
            return { ok: true, message: `Booked ${slot}.` };
          }}
        />
      ) : null}
    </>
  );
}
/** A step-by-step procedure: the back office runs it, and the model reads it to know what it can answer. */
const PROCEDURE = "First ask for the policy number, then verify it, then offer a meeting.";
const routes: AgentRoute[] = [
  { path: "/report-claim", Component: ReportClaim, meta: { title: "Report a claim", description: "Reporting damage." } },
];
function App({ s2s, tts }: { s2s: S2sDescriptor; tts?: TtsDescriptor }) {
  return (
    <Agent s2s={s2s} {...(tts ? { tts } : {})}>
      <SystemPrompt>You answer the phone at an insurer.</SystemPrompt>
      <Instruction>{PROCEDURE}</Instruction>
      <Skills>
        {routes.map((route) => (
          <Skill key={route.path} path={route.path}>
            {route.meta?.title}
          </Skill>
        ))}
      </Skills>
    </Agent>
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`never: ${what}`);
    await sleep(10);
  }
}

type Step = { text?: string; calls?: Array<{ name: string; input?: Record<string, unknown> }> };
type CallOptions = {
  env?: Record<string, string>;
  firstLine?: string;
  steps?: Step[];
  firstTurn?: "agent";
  quietMs?: number;
  startFails?: boolean;
  /** The agent's own track and TTS voice, for the line a failed call ends on. */
  agentTrack?: ReturnType<typeof agentTrack>;
  /** The agent's TTS, `<Agent tts>`. */
  tts?: TtsDescriptor;
};

/** A KugelAudio TTS socket (`/ws/tts/multi`): each line it is given comes back as 100 ms of audio. */
async function startFakeKugelTts() {
  const texts: string[] = [];
  const keys: Array<string | null> = [];
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  server.on("connection", (socket, request) => {
    keys.push(new URL(request.url ?? "/", "http://fake").searchParams.get("api_key"));
    socket.on("message", (data) => {
      const frame = JSON.parse(String(data)) as { context_id?: string; text?: string; close_context?: boolean; immediate?: boolean };
      if (frame.text) texts.push(frame.text);
      if (!frame.close_context || frame.immediate) return;
      socket.send(JSON.stringify({ context_id: frame.context_id, audio: Buffer.alloc(4800).toString("base64") }));
      socket.send(JSON.stringify({ context_id: frame.context_id, context_closed: true }));
    });
  });
  const { port } = server.address() as { port: number };
  return { origin: `http://127.0.0.1:${port}`, said: () => texts.join("").trim(), keys, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** The agent's own audio track and a TTS voice that says each line as one 48 kHz frame
 * (`voice: false`: the agent's TTS is built from its settings, as a host without one builds it). */
function agentTrack({ voice = true } = {}) {
  const said: string[] = [];
  const sink = {
    captureFrame: vi.fn(async (_frame: AudioFrame) => {}),
    waitForPlayout: vi.fn(async () => true),
    clearQueue: vi.fn(),
    close: vi.fn(async () => {}),
  } satisfies TransferAudioSink;
  const tts = {
    synthesize: (text: string) => {
      said.push(text);
      return Object.assign((async function* () { yield { frame: { sampleRate: 48_000 } }; })(), { error: null, close: () => {} });
    },
    close: async () => {},
  };
  return { said, sink, tts: voice ? tts : null, published: vi.fn(async () => sink) };
}

async function call(options: CallOptions & { greeting?: string; drops?: boolean; language?: string } = {}) {
  const model = await startFakeLiveModel({ greeting: options.greeting, drops: options.drops });
  const s2s = openai.live({ baseURL: model.baseURL, voice: "marin", ...(options.language ? { language: options.language } : {}) });
  scope().open.push(async () => void (await model.close()));
  const parts = await callOn(s2s, options, () => model.start() !== undefined);
  return { model, ...parts };
}

/** The call's record, as a host reads it. */
function fakeRecord() {
  const turns: Array<{ speaker: "caller" | "agent"; text: string; final: boolean }> = [];
  const events: Array<{ name: string; payload: Record<string, unknown>; durationMs?: number }> = [];
  const reporter: CallReporter = {
    turn: (turn) => void turns.push(turn),
    event: (name, payload, durationMs) => void events.push({ name, payload, ...(durationMs === undefined ? {} : { durationMs }) }),
    finish: async () => {},
    undelivered: 0,
  };
  return { reporter, turns, events, tools: () => events.filter((event) => event.name === "tool").map((event) => event.payload) };
}

/** 100 ms of a caller speaking at a normal level, at the page's 16 kHz. */
const SPEECH = Buffer.from(new Int16Array(1600).fill(4000).buffer);

async function callOn(s2s: S2sDescriptor, options: CallOptions, started: () => boolean) {
  const Site = () => <App s2s={s2s} tts={options.tts} />;
  const runtime = new AgentSiteRuntime(({ path, loadedPaths }) => agentAppElement(Site, { path, loadedPaths, routes }), {
    maxLoadedSkills: 2,
  });
  const steps = options.steps ?? [];
  const llm = vi.fn(async () => {
    const step = steps.shift() ?? { text: "Done." };
    return {
      text: step.text ?? "",
      toolCalls: (step.calls ?? []).map((tool, index) => ({ id: `c${index}`, name: tool.name, input: tool.input ?? {} })),
    };
  });
  const session = new AgentSession(runtime, llm, {
    ...(options.firstLine ? { opening: () => options.firstLine! } : {}),
  });
  const page = fakePage();
  const room: VoiceCallRoom = {
    name: "call",
    participants: () => [{ identity: "browser" }],
    onParticipantConnected: () => {},
    onParticipantDisconnected: () => {},
    onDisconnected: () => {},
    startSession: async ({ session: live, agent }) => {
      if (options.startFails) throw new RangeError("room of +493012345678 is gone");
      page.input = new PageAudioInput();
      const sync = await createSynchronizer(page.output!, {
        captureText: async () => {},
        flush: () => {},
        onAttached: () => undefined,
        onDetached: () => undefined,
      } as never);
      live.input.audio = page.input;
      live.output.audio = sync.audioOutput;
      live.output.transcription = sync.textOutput;
      await live.start({ agent });
    },
    publishTransferTrack: options.agentTrack?.published ?? (() => Promise.reject(new Error("no phone line"))),
    disconnect: async () => {},
  };
  const closed = vi.fn();
  const record = fakeRecord();
  const spoken: string[] = [];
  const handle = await startVoiceAgent({
    room,
    roomName: "call",
    bundle: { runtime, session } as never,
    client: { bind: () => {}, detach: () => {} } as never,
    env: { ...(options.env ?? { OPENAI_API_KEY: "test-key" }), ...(options.quietMs ? { VOICE_SILENCE_FOLLOWUP_MS: String(options.quietMs) } : {}) } as never,
    onClosed: closed,
    reporter: record.reporter,
    // What the model said, as LiveKit hands it to the call: kept or not, every line is here.
    pipeline: {
      onSession: ({ session: live, events }) =>
        void live.on(events.ConversationItemAdded, ({ item }) => {
          if (item.type === "message" && item.role === "assistant") spoken.push(item.textContent ?? "");
        }),
    },
    ...(options.firstTurn ? { firstTurn: options.firstTurn } : {}),
    ...(options.agentTrack?.tts ? { providers: { tts: options.agentTrack.tts } as never } : {}),
    s2sTimings: {
      answerWindowMs: 400,
      goodbyeStoppedMs: 80,
      connOptions: { maxRetry: 1, retryIntervalMs: 30, timeoutMs: 2_000 },
    },
  });
  await until(started, "the session started");
  // A live microphone: LiveKit ends a caller's line after 800 ms of audio silence (measured by
  // frame sample duration, not wall clock), so pushing 100 ms frames every 15 ms triggers the same
  // 800 ms gate in ~120 ms instead of waiting a real 800 ms per line.
  // `speaking` puts the caller's voice on it, with no transcript: OpenAI Live allows a session to
  // send the caller's transcript only once their line is done, and to send no speech-start event.
  const mic = {
    speaking: false,
    quietFrames: 0,
    /** Wait until the 800 ms AdaptiveNoiseGate has definitely received enough silence frames
     * after speech stops, even on loaded macOS runners where setInterval(15) fires slower. */
    async waitQuiet(frames = 10) {
      const target = this.quietFrames + frames;
      await until(() => !this.speaking && this.quietFrames >= target, "caller microphone quieted", 5_000);
      // Let the async audio stream drain the final silence frame before the model speaks next.
      await sleep(30);
    },
  };
  const microphone = setInterval(() => {
    page.input?.push(mic.speaking ? SPEECH : Buffer.alloc(3200));
    if (mic.speaking) mic.quietFrames = 0;
    else mic.quietFrames += 1;
  }, 15);
  const said = (role: "user" | "assistant") => session.messages.filter((m) => m.role === role && m.content && !("kind" in m && m.kind)).map((m) => m.content);
  scope().open.push(async () => {
    clearInterval(microphone);
    await handle.close();
  });
  return { session, runtime, handle, llm, said, closed, record, mic, spoken };
}
/** session.start holds these and nothing else. */
const LIVE_SESSION_FIELDS = ["audio", "delegation", "instructions", "model"];

beforeAll(() => initializeLogger({ pretty: false, level: "silent" }));

describe.concurrent("a call on <Agent s2s>", { timeout: 12_000 }, () => {
  callIt("starts the model with the agent's prompt and what it can hand over, and no speech providers", async () => {
    const { model } = await call();
    const start = model.start();
    expect(model.authorization).toEqual(["Bearer test-key"]);
    expect(Object.keys(start).sort()).toEqual(LIVE_SESSION_FIELDS);
    expect(start.delegation).toEqual({ type: "client" });
    expect(start.audio.output.voice).toBe("marin");
    expect(start.instructions).toContain("You answer the phone at an insurer.");
    expect(start.instructions).toContain("A back office works behind you");
    expect(start.instructions).toContain("The back office does this:\n- The caller's answer to a question the back office asked");
    expect(start.instructions).toContain("- Report a claim: Reporting damage.\n  - verify_policy: Check the policy.");
    expect(start.instructions).not.toMatch(/read_skill|end_call/);
  });

  callIt("tells a stock client's model the call's language, in that language, in the field the model reads", async () => {
    const { model } = await call({ language: "de" });
    const start = model.start();
    expect(Object.keys(start).sort()).toEqual(LIVE_SESSION_FIELDS);
    expect(start.instructions).toContain("Sprich mit dem Anrufer Deutsch. Hinter dir arbeitet ein Backoffice:");
    expect(start.instructions).toContain("Das Backoffice übernimmt:\n- Die Antwort des Anrufers");
    expect(start.instructions).not.toContain("A back office works behind you");
  });

  callIt("gives the agent's root <Instruction> to the model and to llm", async () => {
    const { model, llm } = await call({ steps: [{ text: "Policy noted." }] });
    expect(model.start().instructions).toContain(PROCEDURE);
    model.callerSays("My policy is P-1.", { delegate: true });
    await until(() => model.commentary().length === 1, "the delegation was answered");
    expect(JSON.stringify(llm.mock.calls[0])).toContain(PROCEDURE);
  });

  callIt("reports the back office's tool calls to the call's record, in the shape a cascaded call does", async () => {
    const { model, record, session } = await call({
      steps: [
        { calls: [{ name: "read_skill", input: { skill: "/report-claim" } }] },
        { calls: [{ name: "verify_policy", input: { policy: "P-1" } }] },
        { text: "Policy P-1 is verified." },
      ],
    });
    model.callerSays("My policy is P-1.", { delegate: true });
    await until(() => model.commentary().length === 1, "the result went back");
    expect(record.tools()).toEqual([
      // A result that says nothing beyond `ok` adds nothing; a tool's answer is its `result`.
      { name: "read_skill", arguments: { skill: "/report-claim" }, ok: true },
      { name: "verify_policy", arguments: { policy: "P-1" }, ok: true, skillPath: "/report-claim", result: { message: "Verified." } },
    ]);
    // The conversation keeps them too, which is what the preview shows.
    expect(session.messages.flatMap((message) => ("toolCalls" in message ? (message.toolCalls ?? []) : [])).map((tool) => tool.name)).toEqual(["read_skill", "verify_policy"]);
  });

  callIt("reports a call held for the caller's yes as held, with its read-back", async () => {
    const { model, session, record } = await call({
      steps: [
        { calls: [{ name: "read_skill", input: { skill: "/report-claim" } }] },
        { calls: [{ name: "verify_policy", input: { policy: "P-1" } }] },
        { calls: [{ name: "book_meeting", input: { slot: "Tuesday" } }] },
      ],
    });
    model.callerSays("Book Tuesday.", { delegate: true });
    await until(() => session.pendingConfirmation !== null && model.commentary().length === 1, "the action was held");
    expect(record.tools().at(-1)).toEqual({
      name: "book_meeting",
      arguments: { slot: "Tuesday" },
      ok: false,
      skillPath: "/report-claim",
      heldFor: "Book Tuesday: is that right?",
      // What the model was answered: nothing ran yet.
      result: { message: expect.stringContaining("Held, not run") },
    });
  });

  callIt("keeps one caller line, and one in the record, when the model sends the line again as it grows", async () => {
    const { model, said, record, mic } = await call();
    mic.speaking = true;
    model.callerSays("A table for four");
    await until(() => said("user").includes("A table for four"), "the first part was recorded", 8_000);
    model.callerSays("A table for four at eight", { gapMs: 0 });
    await until(() => said("user").includes("A table for four at eight"), "the second part was recorded", 8_000);
    model.callerSays("A table for four at eight thirty", { gapMs: 0 });
    await until(() => said("user").includes("A table for four at eight thirty"), "the third part was recorded", 8_000);
    mic.speaking = false;
    await mic.waitQuiet();
    await model.say("Thanks, one moment.");
    await until(() => said("assistant").includes("Thanks, one moment."), "the model answered");
    expect(said("user")).toEqual(["A table for four at eight thirty"]);
    expect(record.turns).toEqual([
      { speaker: "caller", text: "A table for four at eight thirty", final: true },
      { speaker: "agent", text: "Thanks, one moment.", final: true },
    ]);
  });

  callIt("reports a caller's turn the model heard in parts as one line, once the turn is over", async () => {
    const { model, said, record, mic } = await call();
    mic.speaking = true;
    model.callerSays("A table for four");
    await until(() => said("user").includes("A table for four"), "the first part was recorded", 8_000);
    model.callerSays("at eight thirty.", { gapMs: 0 });
    await until(() => said("user").includes("A table for four at eight thirty."), "the second part was recorded", 8_000);
    expect(record.turns).toEqual([]);
    mic.speaking = false;
    await mic.waitQuiet();
    await model.say("Thanks.");
    await until(() => said("assistant").includes("Thanks."), "the model answered");
    expect(record.turns.map((turn) => turn.text)).toEqual(["A table for four at eight thirty.", "Thanks."]);
  });

  callIt("sends the caller's audio to the model and keeps a turn it answered alone, with no LLM call", async () => {
    const { model, said, llm } = await call();
    await until(() => model.appendedBytes() > 0, "audio reached the model");
    model.callerSays("Hello there.");
    await sleep(25);
    await model.say("Hi, how can I help?");
    await until(() => said("user").length >= 1 && said("assistant").length >= 1, "the lines were recorded");
    model.callerSays("Just checking.");
    expect(said("user")[0]).toBe("Hello there.");
    expect(said("assistant")[0]).toContain("Hi, how can I help?");
    expect(llm).not.toHaveBeenCalled();
  });

  callIt("runs a delegated turn on llm through skills and tools, and answers that delegation", async () => {
    const { model, said, llm } = await call({
      steps: [
        { calls: [{ name: "read_skill", input: { skill: "/report-claim" } }] },
        { calls: [{ name: "verify_policy", input: { policy: "P-1" } }] },
        { text: "Policy P-1 is verified." },
      ],
    });
    model.callerSays("My policy is P-1.", { delegate: true });
    await until(() => model.commentary().length === 1, "the result went back");
    expect(model.commentary()[0]).toMatchObject({ content: "Policy P-1 is verified.", delegation_id: expect.stringMatching(/^del_/) });
    expect(scope().ran).toEqual(["verify_policy P-1"]);
    expect(llm).toHaveBeenCalledTimes(3);
    await until(() => said("assistant").some((line) => line.includes("Policy P-1 is verified.")), "the model said it");
    expect(said("user").filter((line) => line === "My policy is P-1.")).toHaveLength(1);
  });

  callIt("holds a confirm tool, sends its read-back, and runs it on the caller's yes without a delegation", async () => {
    const { model, session, said } = await call({
      steps: [
        { calls: [{ name: "read_skill", input: { skill: "/report-claim" } }] },
        { calls: [{ name: "verify_policy", input: { policy: "P-1" } }] },
        { calls: [{ name: "book_meeting", input: { slot: "Tuesday" } }] },
        { text: "yes" },
        { text: "You are booked for Tuesday." },
      ],
    });
    model.callerSays("Book Tuesday.", { delegate: true });
    await until(() => session.pendingConfirmation !== null && model.commentary().length === 1, "the action was held");
    expect(model.commentary()[0]?.content).toContain("Book Tuesday: is that right?");
    expect(scope().ran).toEqual(["verify_policy P-1"]);
    await until(() => said("assistant").some((line) => line.includes("is that right?")), "the model asked");

    model.callerSays("Yes, that's right.");
    await model.say("One moment.");
    await until(() => scope().ran.length === 2, "the action ran");
    expect(scope().ran).toEqual(["verify_policy P-1", "book_meeting Tuesday"]);
    await until(() => model.commentary().length === 2, "the result went back");
  });

  callIt("offers llm no tool that ends a handed-over job with nothing", async () => {
    const { model, llm } = await call({ steps: [{ text: "What is your account number?" }] });
    model.callerSays("Uh.", { delegate: true });
    await until(() => model.commentary().length === 1, "the delegation was answered");
    const [request] = llm.mock.calls[0] as unknown as [{ tools: Array<{ name: string }> }];
    expect(request.tools.map((tool) => tool.name)).not.toContain("skip_turn");
    expect(JSON.stringify(request)).toContain("never with nothing");
    expect(JSON.stringify(request)).toContain("call it now instead of asking the caller to confirm it again");
    expect(JSON.stringify(request)).toContain("unless you called that tool in this turn");
    expect(model.start().instructions).not.toContain("never with nothing");
  });

  callIt("gives every delegation an answer, even from an empty turn", async () => {
    const { model } = await call({ steps: [{ text: "[pauses]" }, { text: "[pauses]" }] });
    model.callerSays("Mhm.", { delegate: true });
    await until(() => model.commentary().length === 1, "the delegation was answered");
    expect(model.commentary()[0]?.content).toContain("Nothing to add");
  });

  callIt("records the model's words, not the back office's, when it answers a delegation", async () => {
    const { model, said } = await call({ steps: [{ text: "Back office wording." }] });
    model.callerSays("A question.", { delegate: true });
    await until(() => model.commentary().length === 1, "the result went back");
    await until(() => said("assistant").includes("Back office wording."), "the model said it");
    expect(said("assistant")).toEqual(["Back office wording."]);
  });

  callIt("joins a line a pause cut in two", async () => {
    const { model, said } = await call();
    model.callerSays("My number is P");
    await until(() => said("user").includes("My number is P"), "the first part was recorded", 3000);
    model.callerSays("1234.");
    await until(() => said("user").join(" ").includes("1234."), "the second part was recorded", 3000);
    expect(said("user")).toEqual(["My number is P 1234."]);
  });

  callIt("asks llm after a quiet spell, so a goodbye the model answered alone still ends the call", async () => {
    const { model, closed, llm, said } = await call({
      quietMs: 100,
      steps: [{ calls: [{ name: "end_call", input: { goodbye: "Thanks, bye." } }] }],
    });
    model.callerSays("That's all, bye.");
    await until(() => said("user").includes("That's all, bye."), "the caller line was recorded", 8_000);
    await model.say("Goodbye!");
    await until(() => said("assistant").includes("Goodbye!"), "the model answered alone");
    expect(llm).not.toHaveBeenCalled();
    await until(() => closed.mock.calls.length === 1, "the call ended", 10_000);
    // Not "once": the goodbye is a new line of the model's, and on a loaded machine its own quiet
    // spell (100 ms here) can pass before the call has closed.
    expect(llm).toHaveBeenCalled();
  });

  callIt("stays on the call and says nothing when llm finds it is not over", async () => {
    const { model, closed, llm, said } = await call({ quietMs: 80, steps: [{ text: "Waiting." }] });
    model.callerSays("Let me think.");
    await until(() => said("user").includes("Let me think."), "the caller line was recorded", 8_000);
    await model.say("Take your time.");
    await until(() => said("assistant").includes("Take your time."), "the model answered alone");
    await until(() => llm.mock.calls.length === 1, "llm was asked", 8000);
    await sleep(100);
    expect(closed).not.toHaveBeenCalled();
    expect(model.commentary()).toEqual([]);
  });

  callIt("never checks in while the caller is speaking, though the model sent no transcript yet", async () => {
    const { model, llm, said, mic } = await call({ quietMs: 120, steps: [{ text: "How many people is the table for?" }] });
    model.callerSays("Let me find it.");
    await until(() => said("user").includes("Let me find it."), "the caller line was recorded", 8_000);
    await model.say("Sure, take your time.");
    await until(() => said("assistant").includes("Sure, take your time."), "the model answered alone");
    mic.speaking = true;
    await sleep(200);
    mic.speaking = false;
    await mic.waitQuiet(10);
    await sleep(160);
    // The caller spoke after that line: the model answers them, so nothing checks in for it.
    expect(llm).not.toHaveBeenCalled();
    expect(model.commentary()).toEqual([]);

    await model.say("Are you still there?");
    await until(() => llm.mock.calls.length === 1, "llm was asked after a real quiet");
  });

  callIt("records how long the caller waited for the model's reply, once per caller line", async () => {
    const { model, mic, said, record } = await call();
    // The gate learns the line's noise floor from quiet first, as on a real call.
    await mic.waitQuiet(20);
    mic.speaking = true;
    await sleep(200);
    mic.speaking = false;
    await mic.waitQuiet(10);
    await model.say("Sure, one moment.");
    await until(() => said("assistant").includes("Sure, one moment."), "the model answered");
    await model.say("Anything else?");
    await until(() => said("assistant").includes("Anything else?"), "the model spoke again");
    const waits = record.events.filter((event) => event.name === "latency");
    expect(waits).toEqual([{ name: "latency", payload: { metric: "end_to_end" }, durationMs: expect.any(Number) }]);
    expect(waits[0]!.durationMs).toBeGreaterThan(0);
  });

  callIt("checks in once per line of the model's, however long the quiet lasts", async () => {
    const { model, llm, said } = await call({ quietMs: 80, steps: [{ text: "Waiting." }] });
    model.callerSays("Let me think.");
    await until(() => said("user").includes("Let me think."), "the caller line was recorded", 8_000);
    await model.say("Take your time.");
    await until(() => said("assistant").includes("Take your time."), "the model answered alone");
    await until(() => llm.mock.calls.length === 1, "llm was asked");
    await sleep(150);
    expect(llm).toHaveBeenCalledTimes(1);
  });

  callIt("gives the model nothing to say from a check-in that did not end the call", async () => {
    const { model, llm, said, closed, record } = await call({ quietMs: 80, steps: [{ text: "How many people is the table for?" }] });
    model.callerSays("Let me think.");
    await until(() => said("user").includes("Let me think."), "the caller line was recorded", 8_000);
    await model.say("Take your time.");
    await until(() => said("assistant").includes("Take your time."), "the model answered alone");
    await until(() => llm.mock.calls.length === 1, "llm was asked");
    await sleep(100);
    expect(model.commentary()).toEqual([]);
    expect(closed).not.toHaveBeenCalled();
    expect(said("assistant")).toEqual(["Take your time."]);
    expect(record.turns.map((turn) => turn.text)).toEqual(["Let me think.", "Take your time."]);
  });

  callIt("tells the model to hand over the end of the call, since only the back office can hang up", async () => {
    const { model } = await call();
    expect(model.start().instructions).toContain("You cannot hang up.");
  });

  callIt("hangs up after the model said the goodbye", async () => {
    const { model, closed } = await call({
      steps: [{ calls: [{ name: "end_call", input: { goodbye: "Thanks for calling." } }] }],
    });
    model.callerSays("That's all, bye.", { delegate: true });
    await until(() => model.commentary().length === 1, "the goodbye went to the model");
    expect(model.commentary()[0]?.content).toContain("Thanks for calling.");
    expect(closed).not.toHaveBeenCalled();
    await until(() => closed.mock.calls.length === 1, "the call closed", 8000);
    expect(model.received.some((event) => event.type === "session.close")).toBe(true);
  });

  callIt("ends the call when the model keeps dropping it, instead of reconnecting for ever", async () => {
    const { model, closed } = await call({ drops: true });
    await until(() => closed.mock.calls.length === 1, "the call ended");
    const starts = model.received.filter((event) => event.type === "session.start").length;
    expect(starts).toBeLessThanOrEqual(6);
    await sleep(100);
    expect(model.received.filter((event) => event.type === "session.start").length).toBe(starts);
  });

  callIt("has the model say a fixed first line once, and records it once, as a cascaded call does", async () => {
    const { model, said, record, spoken } = await call({ firstLine: "Hello, this is the claims line." });
    await until(() => model.commentary().length === 1, "the model was asked to open");
    expect(model.commentary()[0]?.content).toContain('"Hello, this is the claims line."');
    expect(model.start().instructions).not.toContain("Hello, this is the claims line.");
    // The fake model says the whole commentary: that is its opening line.
    await until(() => spoken.length === 1, "the model's opening was transcribed");
    model.callerSays("Hi.");
    await sleep(50);
    expect(said("assistant")).toEqual(["Hello, this is the claims line."]);
    expect(record.turns.filter((turn) => turn.speaker === "agent").map((turn) => turn.text)).toEqual(["Hello, this is the claims line."]);
    expect(model.commentary()).toHaveLength(1);
  });

  callIt("answers typed words through the back office, which the model cannot hear", async () => {
    const { model, handle } = await call({ steps: [{ text: "Typed answer." }] });
    await handle.sendText("Typed question.");
    await until(() => model.commentary().length === 1, "the answer went back");
    expect(model.commentary()[0]).toMatchObject({ content: "Typed answer.", delegation_id: null });
  });
});

describe.concurrent("a call on openai.live()", { timeout: 12_000 }, () => {
  callIt("is the same call, and the model is asked to open it", async () => {
    const model = await startFakeLiveModel();
    scope().open.push(async () => void (await model.close()));
    const { said } = await callOn(openai.live({ baseURL: model.baseURL, voice: "marin" }), { firstTurn: "agent", steps: [{ text: "Done for you." }] }, () => model.start() !== undefined);
    expect(model.start().model).toBe("gpt-live-1");
    expect(Object.keys(model.start()).sort()).toEqual(LIVE_SESSION_FIELDS);
    expect(model.start().instructions).toContain("Report a claim");
    await until(() => model.commentary().length === 1, "the model was asked to open");
    expect(model.commentary()[0]?.content).toContain("Open the call now.");
    model.callerSays("Do it.", { delegate: true });
    await until(() => model.commentary().some((event) => event.content === "Done for you."), "the delegation was answered");
    await until(() => said("user").includes("Do it."), "the line was recorded");
  });

  callIt("connects with the key apiKeyEnv names, read from the call's environment", async () => {
    const model = await startFakeLiveModel();
    scope().open.push(async () => void (await model.close()));
    const s2s = openai.live({ baseURL: model.baseURL, voice: "marin", apiKeyEnv: "ENDPOINT_KEY" });
    await callOn(s2s, { env: { ENDPOINT_KEY: "endpoint-key" } }, () => model.start() !== undefined);
    expect(model.authorization).toEqual(["Bearer endpoint-key"]);
  });
});

describe.concurrent("a call on openai.live({ verbatim: true })", { timeout: 12_000 }, () => {
  async function verbatimCall(steps: NonNullable<CallOptions["steps"]>) {
    const model = await startFakeLiveModel();
    scope().open.push(async () => void (await model.close()));
    const call = await callOn(openai.live({ baseURL: model.baseURL, verbatim: true }), { firstTurn: "agent", steps }, () => model.start() !== undefined);
    await until(() => model.commentary().length === 1, "the model was asked to open");
    await until(() => call.spoken.length === 1, "the model opened");
    return { model, ...call };
  }

  callIt("asks for each reply word for word, and the back office remembers saying it", async () => {
    const { model, said } = await verbatimCall([{ text: "Would Monday suit you?" }]);
    expect(model.commentary()[0]).not.toHaveProperty("expects_reply");
    model.callerSays("My internet is down.", { delegate: true });
    await until(() => model.commentary().length === 2, "the reply went back");
    expect(model.commentary()[1]).toMatchObject({ content: "Would Monday suit you?", delegation_id: expect.stringMatching(/^del_/), expects_reply: true });
    await until(() => said("assistant").includes("Would Monday suit you?"), "the reply was kept");
  });

  callIt("keeps a reply once, and what the model says beside it", async () => {
    const { model, said, spoken } = await verbatimCall([{ text: "Would Monday suit you?" }]);
    model.callerSays("My internet is down.", { delegate: true });
    await until(() => spoken.some((line) => line.includes("Would Monday suit you?")), "the reply was said");
    model.say("One moment, please.");
    await until(() => said("user").includes("My internet is down."), "the line was recorded");
    await until(() => spoken.some((line) => line.includes("One moment, please.")), "the model's line finished");
    expect(said("assistant")).toContain("One moment, please.");
    expect(said("assistant").filter((line) => line === "Would Monday suit you?")).toHaveLength(1);
  });

  callIt("leaves an empty turn a note to the model", async () => {
    const { model } = await verbatimCall([{ text: "[pauses]" }, { text: "[pauses]" }]);
    model.callerSays("Mhm.", { delegate: true });
    await until(() => model.commentary().length === 2, "the delegation was answered");
    expect(model.commentary()[1]?.content).toContain("Nothing to add");
    expect(model.commentary()[1]).not.toHaveProperty("expects_reply");
  });

  callIt("keeps what the model says after a turn with nothing to add", async () => {
    const { model, said, spoken } = await verbatimCall([{ text: "Would Monday suit you?" }, { text: "[pauses]" }, { text: "[pauses]" }]);
    model.callerSays("My internet is down.", { delegate: true });
    await until(() => model.commentary().length === 2, "the reply went back");
    await until(() => spoken.some((line) => line.includes("Would Monday suit you?")), "the reply was said");
    model.callerSays("Mhm.", { delegate: true });
    await until(() => model.commentary().length === 3, "the empty turn went back");
    await until(() => spoken.some((line) => line.includes("Nothing to add")), "the note was said");
    await model.say("Should I book Monday at ten for you?");
    await until(() => said("assistant").some((line) => line.includes("Should I book Monday at ten for you?")), "the model's question was kept");
  });

  callIt("keeps a typed answer once, since it is not said as written", async () => {
    const { model, handle, said, spoken } = await verbatimCall([{ text: "Typed answer." }]);
    await handle.sendText("Typed question.");
    await until(() => model.commentary().length === 2, "the answer went back");
    expect(model.commentary()[1]).not.toHaveProperty("expects_reply");
    await until(() => spoken.some((line) => line.includes("Typed answer.")), "the model said it");
    expect(said("assistant").filter((line) => line.includes("Typed answer."))).toHaveLength(1);
  });
});

describe.concurrent("a call on openai.live() without verbatim", { timeout: 12_000 }, () => {
  callIt("sends no expects_reply", async () => {
    const model = await startFakeLiveModel();
    scope().open.push(async () => void (await model.close()));
    await callOn(openai.live({ baseURL: model.baseURL }), { firstTurn: "agent", steps: [{ text: "Done for you." }] }, () => model.start() !== undefined);
    await until(() => model.commentary().length === 1, "the model was asked to open");
    model.callerSays("Do it.", { delegate: true });
    await until(() => model.commentary().length === 2, "the delegation was answered");
    expect(model.commentary()[1]).not.toHaveProperty("expects_reply");
  });
});

describe.concurrent("a call on openai.realtime()", { timeout: 12_000 }, () => {
  const askBackOffice = (request: string) => ({ calls: [{ name: "ask_back_office", args: { request } }] });

  async function realtimeCall(steps: Step[], options: { verbatim?: boolean } = {}) {
    const model = await startFakeRealtimeModel();
    scope().open.push(async () => model.close());
    const sent = () => (model.state.wire as Wire[]).find((event) => event.type === "session.update" && event.session?.instructions);
    const parts = await callOn(openai.realtime({ baseURL: model.baseURL, model: "fake", ...options }), { steps }, () => sent() !== undefined);
    return { model, sent, ...parts };
  }
  type Wire = { type: string; item?: { type: string; output: string }; session?: { instructions?: string; tools?: Array<{ name: string }> } };
  const toolOutputs = (model: { state: { wire: Wire[] } }) =>
    model.state.wire.filter((event) => event.type === "conversation.item.create" && event.item?.type === "function_call_output").map((event) => event.item!.output);

  callIt("ignores verbatim, which only openai.live() has", async () => {
    const { model, handle, said, spoken } = await realtimeCall([{ text: "Typed answer." }], { verbatim: true });
    model.state.script.push({ text: "Typed answer." });
    await handle.sendText("Typed question.");
    await until(() => spoken.some((line) => line.includes("Typed answer.")), "the model said it");
    expect(said("assistant").filter((line) => line.includes("Typed answer."))).toHaveLength(1);
  });

  callIt("gives the model one tool and the agent's prompt, and none of the agent's tools", async () => {
    const { sent, model } = await realtimeCall([]);
    const wire = model.state.wire as Wire[];
    await until(() => wire.some((event) => event.type === "session.update" && event.session?.tools), "the tool was sent");
    const update = wire.find((event) => event.type === "session.update" && event.session?.tools);
    expect(update?.session?.tools?.map((tool) => tool.name)).toEqual(["ask_back_office"]);
    expect(sent()?.session?.instructions).toContain("You answer the phone at an insurer.");
    expect(model.state.authorization).toBe("Bearer test-key");
  });

  callIt("runs the turn on llm when the model calls it, and returns the outcome as the tool's result", async () => {
    const { model, said } = await realtimeCall([
      { calls: [{ name: "read_skill", input: { skill: "/report-claim" } }] },
      { calls: [{ name: "verify_policy", input: { policy: "P-1" } }] },
      { text: "Policy P-1 is verified." },
    ]);
    model.state.script.push({ text: "Your policy checks out." });
    await model.callerSays("My policy is P-1.", { reply: askBackOffice("Verify policy P-1") });
    await until(() => toolOutputs(model).length === 1, "the result went back");
    expect(toolOutputs(model)[0]).toContain("Policy P-1 is verified.");
    expect(scope().ran).toEqual(["verify_policy P-1"]);
    await until(() => said("assistant").some((line) => line.includes("Your policy checks out.")), "the model said it");
    await until(() => said("user").includes("My policy is P-1."), "the caller's line was recorded");
  });

  callIt("releases a held action only on the caller's own words, whatever the model calls", async () => {
    const { model, session, llm } = await realtimeCall([
      { calls: [{ name: "read_skill", input: { skill: "/report-claim" } }] },
      { calls: [{ name: "verify_policy", input: { policy: "P-1" } }] },
      { calls: [{ name: "book_meeting", input: { slot: "Tuesday" } }] },
      // A plain "Yes." is read without the confirmation check.
      { text: "You are booked." },
    ]);
    model.state.script.push({ text: "Book Tuesday, is that right?" });
    await model.callerSays("Book Tuesday.", { reply: askBackOffice("Book Tuesday") });
    await until(() => session.pendingConfirmation !== null, "the action was held");
    expect(scope().ran).toEqual(["verify_policy P-1"]);

    await model.callerSays("Yes.", { reply: askBackOffice("The caller confirmed") });
    await until(() => scope().ran.length === 2 && toolOutputs(model).length === 2, "the action ran and the call got its result");
    expect(scope().ran).toEqual(["verify_policy P-1", "book_meeting Tuesday"]);
    expect(llm).toHaveBeenCalledTimes(4);
    // The tool call lands during the turn or after it: the outcome reaches the model either way.
    const told = () => JSON.stringify([toolOutputs(model), model.responses()]);
    await until(() => told().includes("You are booked."), "the model was told");
  });

  callIt("waits for the caller's own words when the model's tool call comes first", async () => {
    const { model, session, said } = await realtimeCall([
      { calls: [{ name: "read_skill", input: { skill: "/report-claim" } }] },
      { calls: [{ name: "verify_policy", input: { policy: "P-1" } }] },
      { calls: [{ name: "book_meeting", input: { slot: "Tuesday" } }] },
      // A plain "Yes." is read without the confirmation check.
      { text: "You are booked." },
    ]);
    model.state.script.push({ text: "Book Tuesday, is that right?" });
    await model.callerSays("Book Tuesday.", { reply: askBackOffice("Book Tuesday") });
    await until(() => session.pendingConfirmation !== null && toolOutputs(model).length === 1, "the action was held");
    await until(() => said("assistant").some((line) => line.includes("is that right?")), "the model asked");
    await sleep(50);

    void model.toolCall(askBackOffice("The caller confirmed"));
    await sleep(50);
    expect(toolOutputs(model)).toHaveLength(1);
    expect(scope().ran).toEqual(["verify_policy P-1"]);

    await model.callerSays("Yes.");
    await until(() => scope().ran.length === 2, "the caller's words released it");
    await until(() => toolOutputs(model).length === 2, "the waiting tool call got the outcome");
    expect(toolOutputs(model).at(-1)).toContain("You are booked.");
    expect(said("user").filter((line) => line === "Yes.")).toHaveLength(1);
  });

  callIt("does not take a late transcript of what the caller said before the question as the answer", async () => {
    const { model, session, llm, said } = await realtimeCall([
      { calls: [{ name: "read_skill", input: { skill: "/report-claim" } }] },
      { calls: [{ name: "verify_policy", input: { policy: "P-1" } }] },
      { calls: [{ name: "book_meeting", input: { slot: "Tuesday" } }] },
      { text: "no" },
      { text: "Nothing was booked." },
    ]);
    const request = model.callerStarts();
    model.state.script.push({ text: "Book Tuesday, is that right?" });
    await model.toolCall(askBackOffice("Book Tuesday"));
    await until(() => session.pendingConfirmation !== null && toolOutputs(model).length === 1, "the action was held");
    const asked = llm.mock.calls.length;

    const answer = model.callerStarts();
    request("Please book Tuesday for me.");
    await until(() => said("user").includes("Please book Tuesday for me."), "the late line was recorded");
    await sleep(120);
    expect(llm).toHaveBeenCalledTimes(asked);
    expect(session.pendingConfirmation).not.toBeNull();

    answer("No, don't.");
    await until(() => session.pendingConfirmation === null, "the caller's real answer was taken");
    expect(scope().ran).toEqual(["verify_policy P-1"]);
  });

  callIt("tells the model no answer came when the caller stays silent, and runs nothing", async () => {
    const { model, session, said } = await realtimeCall([
      { calls: [{ name: "read_skill", input: { skill: "/report-claim" } }] },
      { calls: [{ name: "verify_policy", input: { policy: "P-1" } }] },
      { calls: [{ name: "book_meeting", input: { slot: "Tuesday" } }] },
    ]);
    model.state.script.push({ text: "Book Tuesday, is that right?" });
    await model.callerSays("Book Tuesday.", { reply: askBackOffice("Book Tuesday") });
    await until(() => session.pendingConfirmation !== null && toolOutputs(model).length === 1, "the action was held");
    await until(() => said("assistant").some((line) => line.includes("is that right?")), "the model asked");
    await sleep(50);
    await model.toolCall(askBackOffice("The caller confirmed"));
    await until(() => toolOutputs(model).length === 2, "the tool call was answered", 6000);
    expect(toolOutputs(model).at(-1)).toContain("has not answered yet");
    expect(scope().ran).toEqual(["verify_policy P-1"]);
  });

  callIt("keeps the model's request and the back office's words out of what the call said", async () => {
    const { model, said, session } = await realtimeCall([{ text: "Back office wording." }]);
    model.state.script.push({ text: "Spoken wording." });
    await model.callerSays("Caller wording.", { reply: askBackOffice("Model wording") });
    await until(() => said("assistant").includes("Spoken wording."), "the model spoke");
    await until(() => said("user").includes("Caller wording."), "the caller's line was recorded");
    expect(said("user")).toEqual(["Caller wording."]);
    expect(said("assistant")).toEqual(["Spoken wording."]);
    const request = session.messages.find((m) => m.content === "Model wording");
    expect(request).toMatchObject({ role: "user", kind: "synthetic" });
  });
});

describe("a call on <Agent s2s> whose session cannot start", { timeout: 12_000 }, () => {
  aloneIt("is closed, and its span says it failed with the error's class and nothing of its message", async () => {
    const exporter = new InMemorySpanExporter();
    trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
    try {
      const model = await startFakeLiveModel({});
      scope().open.push(async () => void (await model.close()));
      const s2s = openai.live({ baseURL: model.baseURL, voice: "marin" });
      const { closed } = await callOn(s2s, { startFails: true }, () => true);
      await until(() => closed.mock.calls.length > 0, "the call closed");

      const call = exporter.getFinishedSpans().find((span) => span.name.startsWith("invoke_agent"))!;
      expect(call.status).toEqual({ code: 2 }); // SpanStatusCode.ERROR
      expect(call.attributes["error.type"]).toBe("RangeError");
      expect(call.events.map((event) => [event.name, event.attributes])).toEqual([["exception", { "exception.type": "RangeError" }]]);
      expect(JSON.stringify(call.attributes)).not.toContain("493012345678");
    } finally {
      trace.disable();
    }
  });
});

describe("a call on <Agent s2s> whose model cannot take it", { timeout: 12_000 }, () => {
  async function failedStart(options: Partial<CallOptions> = {}) {
    const model = await startFakeLiveModel({});
    scope().open.push(async () => void (await model.close()));
    const s2s = openai.live({ baseURL: model.baseURL, voice: "marin", language: "de" });
    return callOn(s2s, { startFails: true, ...options }, () => true);
  }

  callIt("tells the caller in the agent's language, in its own voice, before it hangs up", async () => {
    const track = agentTrack();
    const { closed, record } = await failedStart({ agentTrack: track });
    await until(() => closed.mock.calls.length > 0, "the call closed");

    const line = fallbackReplies("de").refused;
    expect(track.said).toEqual([line]);
    expect(track.published).toHaveBeenCalledOnce();
    expect(track.sink.captureFrame).toHaveBeenCalledOnce();
    expect(track.sink.waitForPlayout).toHaveBeenCalledOnce();
    expect(track.sink.close).toHaveBeenCalledOnce();
    expect(record.turns).toContainEqual({ speaker: "agent", text: line, final: true });
  });

  callIt("keeps no line in the record that the caller's side did not play to its end", async () => {
    const track = agentTrack();
    track.sink.waitForPlayout.mockResolvedValue(false);
    const { closed, record } = await failedStart({ agentTrack: track });
    await until(() => closed.mock.calls.length > 0, "the call closed");
    expect(track.said).toEqual([fallbackReplies("de").refused]);
    expect(record.turns.filter((turn) => turn.speaker === "agent")).toEqual([]);
  });

  callIt("tells the caller when the model keeps dropping the call", async () => {
    const track = agentTrack();
    const { closed } = await call({ drops: true, agentTrack: track });
    await until(() => closed.mock.calls.length === 1, "the call ended");
    expect(track.said).toEqual([fallbackReplies("en").refused]);
  });

  describe("handshake refusal on shared key", () => {
    let openaiTts = 0;
    let openaiServer: ReturnType<typeof createServer> | undefined;
    let prevOpenaiBaseUrl: string | undefined;

    beforeAll(async () => {
      // OpenAI's TTS, refusing the shared key as the model did: it must not be the voice asked first.
      openaiServer = createServer((_, res) => {
        openaiTts += 1;
        res.writeHead(401, { "content-type": "application/json" }).end('{"error":{"message":"Incorrect API key provided"}}');
      });
      await new Promise<void>((resolve) => openaiServer!.listen(0, "127.0.0.1", resolve));
      prevOpenaiBaseUrl = process.env.OPENAI_BASE_URL;
      process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(openaiServer.address() as { port: number }).port}/v1`;
    });

    afterAll(async () => {
      if (prevOpenaiBaseUrl === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = prevOpenaiBaseUrl;
      await new Promise((resolve) => openaiServer?.close(resolve));
    });

    callIt("a model that refuses the handshake on a key the agent's TTS shares: KugelAudio's voice says it", async () => {
      const model = await startFakeLiveModel({ refuses: 401 });
      const kugel = await startFakeKugelTts();
      scope().open.push(
        async () => void (await model.close()),
        async () => void (await kugel.close()),
      );
      const track = agentTrack({ voice: false });
      const { closed, record } = await callOn(
        openai.live({ baseURL: model.baseURL, voice: "marin", language: "de" }),
        {
          // openai.tts() reads the very key the model refused.
          tts: openai.tts(),
          env: { OPENAI_API_KEY: "sk-shared", KUGELAUDIO_API_KEY: "kugel-key", KUGELAUDIO_API_BASE: kugel.origin },
          agentTrack: track,
        },
        () => model.refused.length > 0,
      );
      await until(() => closed.mock.calls.length > 0, "the call closed", 10_000);

      const line = fallbackReplies("de").refused;
      expect(model.refused[0]).toBe("Bearer sk-shared");
      expect(kugel.said()).toBe(line);
      expect(kugel.keys).toEqual(["kugel-key"]);
      expect(openaiTts).toBe(0);
      expect(track.published).toHaveBeenCalledOnce();
      expect(track.sink.captureFrame).toHaveBeenCalled();
      expect(track.sink.waitForPlayout).toHaveBeenCalledOnce();
      expect(record.turns).toContainEqual({ speaker: "agent", text: line, final: true });
    });

    callIt("a model that refuses the handshake on the only key there is: the recorded line says it, with no TTS asked", async () => {
      const model = await startFakeLiveModel({ refuses: 403 });
      scope().open.push(async () => void (await model.close()));
      const track = agentTrack({ voice: false });
      const { closed, record } = await callOn(
        openai.live({ baseURL: model.baseURL, voice: "marin", language: "de" }),
        { tts: openai.tts(), env: { OPENAI_API_KEY: "sk-only" }, agentTrack: track },
        () => model.refused.length > 0,
      );
      await until(() => closed.mock.calls.length > 0, "the call closed", 10_000);

      const line = fallbackReplies("de").refused;
      expect(model.refused[0]).toBe("Bearer sk-only");
      expect(openaiTts).toBe(0);
      expect(track.published).toHaveBeenCalledOnce();
      const frames = track.sink.captureFrame.mock.calls.map(([frame]) => frame);
      const seconds = frames.reduce((total, frame) => total + frame.samplesPerChannel, 0) / TRANSFER_AUDIO_SAMPLE_RATE;
      expect(seconds).toBeCloseTo(recordedLine("de").samples.length / RECORDED_LINE_SAMPLE_RATE, 1);
      expect(track.sink.waitForPlayout).toHaveBeenCalledOnce();
      expect(record.turns).toContainEqual({ speaker: "agent", text: line, final: true });
    });
  });

  callIt("a call that ends well says nothing more", async () => {
    const track = agentTrack();
    const { handle, closed } = await call({ agentTrack: track });
    await handle.close();
    expect(closed).toHaveBeenCalledOnce();
    expect(track.published).not.toHaveBeenCalled();
    expect(track.said).toEqual([]);
  });
});

describe("appendPieces", () => {
  it("fits a long result into appends, cut at sentences", () => {
    const pieces = appendPieces("A sentence goes here. ".repeat(200));
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => piece.length <= 1400 && piece.endsWith("."))).toBe(true);
    expect(appendPieces("Short.")).toEqual(["Short."]);
    expect(appendPieces("  ")).toEqual([]);
  });
});
