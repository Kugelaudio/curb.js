import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { initializeLogger, stt, voice } from "@livekit/agents";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { AgentSession, type AgentLlmStreamStep } from "../../../agent-session.js";
import type { AgentTurnTaking } from "../../../config.js";
import { Agent, AgentSiteRuntime, SystemPrompt } from "../../../index.js";
import { BROWSER, FakeRelay, LoudnessVAD } from "../../../test-fixtures/relay-voice.js";
import type { VoiceProviders } from "../providers.js";
import { openRelayCall } from "../relay-host/relay-call-room.js";
import { startVoiceAgent } from "./host.js";
import { KugelTTS } from "./kugel-tts-plugin.js";

/**
 * `turnTaking.earlySpeech` on LiveKit's real `AgentSession`, over the relay's wire, with the real
 * KugelAudio TTS plugin: the speech of the early request's answer is made while the caller's turn
 * is still open, and the committed reply plays it.
 *
 * A partial transcript and a pause send the early request. The turn stays open until the final
 * transcript, which the test holds back.
 */

const QUESTION = "When do you open?";
const FIRST = "We open at nine. ";
const SECOND = "Which day suits you?";
const REPLY = FIRST + SECOND;
const WORD_MS = 400;

type Frame = { context_id: string; text?: string; flush?: boolean; close_context?: boolean; immediate?: boolean };

/** A voice service that answers each text with 400 ms of audio a word, and says when each word is. */
async function voiceService() {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const frames: Frame[] = [];
  const chunks = new Map<string, number>();
  wss.on("connection", (socket) => {
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Frame;
      if (!frame.context_id) return;
      frames.push(frame);
      const context_id = frame.context_id;
      if (frame.text?.trim()) {
        const chunk_id = chunks.get(context_id) ?? 0;
        chunks.set(context_id, chunk_id + 1);
        const words = [...frame.text.matchAll(/\S+/g)];
        socket.send(JSON.stringify({ context_id, chunk_id, audio: Buffer.alloc((24_000 * 2 * words.length * WORD_MS) / 1000).toString("base64") }));
        socket.send(
          JSON.stringify({
            context_id,
            chunk_id,
            original_text: frame.text,
            word_timestamps: words.map((word, i) => ({
              word: word[0],
              start_ms: i * WORD_MS,
              end_ms: (i + 1) * WORD_MS,
              original_char_start: word.index,
              original_char_end: word.index + word[0].length,
            })),
          }),
        );
      }
      if (frame.close_context) socket.send(JSON.stringify({ context_id, context_closed: true }));
    });
  });
  return {
    frames,
    /** What each context was asked to say, in the order the contexts opened. */
    contexts() {
      const said = new Map<string, string>();
      for (const { context_id, text } of frames) said.set(context_id, (said.get(context_id) ?? "") + (text ?? ""));
      return [...said.values()];
    },
    /** The contexts cancelled: what was asked of them, nobody will hear. */
    cancelled() {
      const ids = [...new Set(frames.map((frame) => frame.context_id))];
      return ids.flatMap((id, index) => (frames.some((frame) => frame.context_id === id && frame.immediate) ? [index] : []));
    },
    url: `http://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => wss.close(() => resolve())),
  };
}

/** Answers every request with `REPLY`, a sentence at a time; with `held`, the second sentence
 * arrives after `release`. */
function model(held: boolean) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let requests = 0;
  const streamLlm: AgentLlmStreamStep = async function* () {
    requests += 1;
    yield { delta: FIRST, text: FIRST };
    // The next sentence's first words show that the first one is complete.
    yield { delta: "Which ", text: `${FIRST}Which ` };
    if (held) await gate;
    yield { delta: "day suits you?", text: REPLY };
    return { text: REPLY, toolCalls: [] };
  };
  return { streamLlm, release, requests: () => requests };
}

const waitFor = <T,>(check: () => T) => vi.waitFor(check, { interval: 5, timeout: 10_000 });

async function call(turnTaking: AgentTurnTaking, { held = false } = {}) {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  log.mockClear();
  const service = await voiceService();
  const relay = new FakeRelay();
  const runtime = new AgentSiteRuntime(
    (
      <Agent>
        <SystemPrompt>You help callers.</SystemPrompt>
      </Agent>
    ),
  );
  const llm = model(held);
  const session = new AgentSession(runtime, async () => ({ text: "", toolCalls: [] }), { streamLlm: llm.streamLlm });
  const { room } = await openRelayCall(await relay.listen(), "secret-token");
  const engine = new KugelTTS({
    apiBase: service.url, apiKey: "test-key", voiceId: 1072, modelId: "kugel-3.5", sampleRate: 24_000, language: "en",
  });
  const fake = new stt.testing.FakeSTT();
  const stream = fake.streamCh.next();
  let livekit: voice.AgentSession | null = null;
  const handle = await startVoiceAgent({
    room,
    roomName: "call-1",
    turnTaking: { ...turnTaking, pauseMs: 20 },
    bundle: { runtime, session },
    client: { bind: () => {}, detach: () => {} },
    providers: { stt: fake, tts: engine, descriptors: runtime.settings.current() } as unknown as VoiceProviders,
    vad: new LoudnessVAD(),
    env: { VOICE_ENDPOINTING_MAX_MS: "100" },
    // LiveKit hears no interruption in the first three seconds a call's agent speaks.
    pipeline: {
      session: (current) => ({ ...current, aecWarmupDuration: null }),
      onSession: ({ session: started }) => void (livekit = started),
    },
  });
  relay.say({ type: "participant_connected", participant: BROWSER });
  await relay.until("listen");
  const heard = async (text: string, final: boolean) => (await stream).value.sendFakeTranscript(text, final);
  return {
    service,
    relay,
    session,
    llm,
    heard,
    agentState: () => livekit!.agentState,
    /** What the logs report as made ahead and thrown away. */
    discarded() {
      return log.mock.calls.map((args) => args.join(" "))
        .filter((line) => line.includes("early speech discarded"))
        .map((line) => JSON.parse(line.slice(line.indexOf("{"))) as unknown);
    },
    hangUp: () => handle.close(),
    /** The caller asks and pauses. The turn is not over: no final transcript yet. */
    async ask(text: string) {
      await relay.audio(300, true);
      await heard(text, false);
      await relay.audio(300, false);
    },
    /** Nothing of the reply has reached the caller, the captions or the transcript. */
    expectSilent() {
      expect(relay.voiceFrames).toBe(0);
      expect(session.messages).toEqual([]);
      expect(JSON.stringify(relay.received)).not.toContain("nine");
    },
    close: async () => {
      llm.release();
      await handle.close();
      await engine.close();
      await relay.close();
      await service.close();
    },
  };
}

const EARLY = { earlyRequest: true, earlySpeech: true };
/** The report of a call's first discard, of the whole reply. */
const DISCARDED = [{ chars: REPLY.length, callContexts: 1, callChars: REPLY.length }];

describe("speech made while the caller's turn is still open", { timeout: 30_000 }, () => {
  beforeAll(() => {
    initializeLogger({ pretty: false, level: "silent" });
    for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  });
  afterAll(() => {
    vi.restoreAllMocks();
  });

  it("is made before the turn is over, played once it is, and synthesized once", async () => {
    const t = await call(EARLY);
    try {
      await t.ask(QUESTION);
      await waitFor(() => expect(t.service.frames.some((frame) => frame.flush)).toBe(true));
      expect(t.service.contexts()).toEqual([REPLY]);
      expect(t.service.frames.some((frame) => frame.close_context)).toBe(false);
      t.expectSilent();

      await t.heard(QUESTION, true);
      await waitFor(() => expect(t.session.messages.at(-1)).toMatchObject({ role: "assistant", content: REPLY }));
      await waitFor(() => expect(t.relay.voiceFrames).toBeGreaterThan(5));
      await waitFor(() => expect(t.service.frames.some((frame) => frame.close_context)).toBe(true));
      expect(t.service.contexts()).toEqual([REPLY]);
      expect(t.service.cancelled()).toEqual([]);
      expect(t.discarded()).toEqual([]);
      expect(t.llm.requests()).toBe(1);
    } finally {
      await t.close();
    }
  });

  it("goes on in the same context when the answer is still arriving as the turn ends", async () => {
    const t = await call(EARLY, { held: true });
    try {
      await t.ask(QUESTION);
      await waitFor(() => expect(t.service.contexts()).toEqual([FIRST]));
      t.expectSilent();

      await t.heard(QUESTION, true);
      await waitFor(() => expect(t.relay.voiceFrames).toBeGreaterThan(0));
      t.llm.release();
      await waitFor(() => expect(t.service.frames.some((frame) => frame.close_context)).toBe(true));
      expect(t.service.contexts()).toEqual([REPLY]);
      expect(t.service.cancelled()).toEqual([]);
      await waitFor(() => expect(t.session.messages.at(-1)).toMatchObject({ role: "assistant", content: REPLY }));
    } finally {
      await t.close();
    }
  });

  it("is discarded when the turn's words are not the ones it answered", async () => {
    const t = await call(EARLY);
    try {
      await t.ask(QUESTION);
      await waitFor(() => expect(t.service.contexts()).toEqual([REPLY]));

      await t.heard("When do you close?", true);
      await waitFor(() => expect(t.service.contexts()).toHaveLength(2));
      await waitFor(() => expect(t.relay.voiceFrames).toBeGreaterThan(0));
      expect(t.service.cancelled()).toEqual([0]);
      expect(t.discarded()).toEqual(DISCARDED);
      expect(t.llm.requests()).toBe(2);
    } finally {
      await t.close();
    }
  });

  it("is discarded when the caller goes on speaking", async () => {
    const t = await call(EARLY);
    try {
      await t.ask(QUESTION);
      await waitFor(() => expect(t.service.contexts()).toEqual([REPLY]));

      await t.relay.audio(300, true);
      await waitFor(() => expect(t.service.cancelled()).toEqual([0]));
      expect(t.discarded()).toEqual(DISCARDED);
      t.expectSilent();
    } finally {
      await t.close();
    }
  });

  it("is reported as discarded when the call ends before the turn does", async () => {
    const t = await call(EARLY);
    try {
      await t.ask(QUESTION);
      await waitFor(() => expect(t.service.contexts()).toEqual([REPLY]));

      await t.hangUp();
      await waitFor(() => expect(t.discarded()).toEqual(DISCARDED));
      t.expectSilent();
    } finally {
      await t.close();
    }
  });

  it("is cut to the words the caller heard when they talk over it", async () => {
    const t = await call(EARLY);
    try {
      await t.ask(QUESTION);
      await waitFor(() => expect(t.service.contexts()).toEqual([REPLY]));
      await t.heard(QUESTION, true);
      await waitFor(() => expect(t.agentState()).toBe("speaking"));
      // LiveKit tells how far a cut reply got by how long it has played.
      await new Promise((resolve) => setTimeout(resolve, 1200));

      await t.relay.audio(800, true);
      await waitFor(() => expect(t.relay.count("audio_clear")).toBeGreaterThan(0));
      t.relay.say({ type: "playout_cleared", playedMs: 1400 });
      await waitFor(() => expect(t.session.messages.at(-1)?.content).not.toBe(REPLY));
      const heard = t.session.messages.at(-1)!;
      expect(heard.role).toBe("assistant");
      // More than its first word, at a word's end, and not all of it.
      expect(REPLY.startsWith(`${heard.content} `)).toBe(true);
      expect(heard.content).toContain("We open");
      expect(t.service.contexts()).toEqual([REPLY]);
    } finally {
      await t.close();
    }
  });

  it("is not made without earlySpeech", async () => {
    const t = await call({ earlyRequest: true });
    try {
      await t.ask(QUESTION);
      await waitFor(() => expect(t.llm.requests()).toBe(1));
      await t.relay.audio(100, false);
      expect(t.service.frames).toEqual([]);
      t.expectSilent();

      await t.heard(QUESTION, true);
      await waitFor(() => expect(t.relay.voiceFrames).toBeGreaterThan(5));
      expect(t.service.contexts()).toEqual([REPLY]);
      expect(t.llm.requests()).toBe(1);
    } finally {
      await t.close();
    }
  });
});
