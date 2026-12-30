import { llm, voice } from "@livekit/agents";
import { describe, expect, it } from "vitest";
import { AgentInfoStore } from "../../../info-store.js";
import { kugelaudio } from "../../../providers.js";
import type { AgentTurnStreamEvent } from "../../../llm/types.js";
import { LoudnessVAD } from "../../../test-fixtures/relay-voice.js";
import { CurbVoiceAgent } from "./curb-agent.js";
import { startVoiceAgent, type VoiceAgentStartOptions } from "./host.js";
import { voiceAgentClass, voiceSessionOptions, type VoicePipeline, type VoiceSessionOptions } from "./pipeline.js";

const defaults: VoiceSessionOptions = {
  turnHandling: { turnDetection: "vad", endpointing: { minDelay: 300, maxDelay: 3000 } },
};

function userSaid(text: string): llm.ChatContext {
  const chat = new llm.ChatContext();
  chat.addMessage({ role: "user", content: text });
  return chat;
}

async function replyOf(stream: Awaited<ReturnType<voice.Agent["llmNode"]>>): Promise<string> {
  let reply = "";
  const reader = stream!.getReader();
  for (let read = await reader.read(); !read.done; read = await reader.read()) reply += String(read.value);
  return reply;
}

const curbReplies = {
  instructions: "Test agent",
  async *runTurn(input: string): AsyncGenerator<AgentTurnStreamEvent> {
    yield { type: "delta", delta: `curb: ${input}`, text: `curb: ${input}` };
  },
};

describe("a project's voice pipeline", () => {
  it("leaves the session and the agent alone when there is none", () => {
    expect(voiceSessionOptions(defaults, undefined)).toBe(defaults);
    expect(voiceAgentClass(undefined)).toBe(CurbVoiceAgent);
  });

  it("edits the options the session is built with", () => {
    const options = voiceSessionOptions(defaults, {
      session: (current) => ({
        ...current,
        turnHandling: { ...current.turnHandling, endpointing: { minDelay: 800, maxDelay: 6000 } },
      }),
    });
    expect(options.turnHandling?.endpointing).toEqual({ minDelay: 800, maxDelay: 6000 });
    expect(options.turnHandling?.turnDetection).toBe("vad");
  });

  it("lets a subclass answer a turn itself and leave the rest to Curb", async () => {
    const Agent = voiceAgentClass({
      agent: (Base) =>
        class extends Base {
          override async llmNode(
            chatCtx: llm.ChatContext,
            toolCtx: llm.ToolContext,
            settings: voice.ModelSettings,
          ): ReturnType<voice.Agent["llmNode"]> {
            if (this.turnInputFrom(chatCtx) !== "opening hours") return super.llmNode(chatCtx, toolCtx, settings);
            return new ReadableStream<string>({
              start(controller) {
                controller.enqueue("Nine to five.");
                controller.close();
              },
            }) as Awaited<ReturnType<voice.Agent["llmNode"]>>;
          }
        },
    });
    const agent = new Agent(curbReplies);
    const tools = new llm.ToolContext();

    expect(await replyOf(await agent.llmNode(userSaid("opening hours"), tools, {}))).toBe("Nine to five.");
    expect(await replyOf(await agent.llmNode(userSaid("hello"), tools, {}))).toBe("curb: hello");
  });

  it("lets a subclass run Curb's turn itself", async () => {
    const Agent = voiceAgentClass({
      agent: (Base) =>
        class extends Base {
          async firstDelta(input: string): Promise<string> {
            for await (const event of this.runTurn(input, new AbortController().signal)) {
              if (event.type === "delta") return event.delta;
            }
            return "";
          }
        },
    });
    const agent = new Agent(curbReplies) as CurbVoiceAgent & { firstDelta(input: string): Promise<string> };
    expect(await agent.firstDelta("hello")).toBe("curb: hello");
  });

  it("reaches the session of a real call, in order", async () => {
    const steps: string[] = [];
    const reached = new Error("the session was built");
    const pipeline: VoicePipeline = {
      agent: (Base) => {
        steps.push("agent");
        return Base;
      },
      session: (current) => {
        steps.push(`session ${String(current.turnHandling?.turnDetection)}`);
        return current;
      },
      onSession: ({ session, roomName, events }) => {
        expect(session).toBeInstanceOf(voice.AgentSession);
        expect(events).toBe(voice.AgentSessionEventTypes);
        steps.push(`onSession ${roomName}`);
        throw reached;
      },
    };
    const start = startVoiceAgent({
      room: {},
      roomName: "room-1",
      // What a call reads of its bundle before the session is built: its speech settings, and
      // the info, active skill and span attributes its trace starts from.
      bundle: {
        runtime: { settings: { s2s: () => undefined }, info: new AgentInfoStore(), waitingLine: () => null, snapshot: () => ({ context: { path: "", title: "" } }) },
        session: { spanAttributes: () => ({}) },
      },
      client: { bind() {} },
      providers: { stt: {}, tts: {} },
      vad: new LoudnessVAD(),
      pipeline,
    } as unknown as VoiceAgentStartOptions);

    await expect(start).rejects.toBe(reached);
    expect(steps).toEqual(["agent", "session vad", "onSession room-1"]);
  });

  // LiveKit starts a reply on every STT final unless told not to, and Curb's llmNode runs the
  // whole turn: a reply LiveKit later discards (the caller kept talking) has already run its
  // tools and written its user message to the history, which the model then sees twice.
  it("starts no reply on a turn that is not over", async () => {
    const reached = new Error("the session was built");
    let built: voice.AgentSession | undefined;
    const pipeline: VoicePipeline = {
      onSession: ({ session }) => {
        built = session;
        throw reached;
      },
    };
    const start = startVoiceAgent({
      room: {},
      roomName: "room-1",
      bundle: {
        runtime: { settings: { s2s: () => undefined }, info: new AgentInfoStore(), waitingLine: () => null, snapshot: () => ({ context: { path: "", title: "" } }) },
        session: { spanAttributes: () => ({}) },
      },
      client: { bind() {} },
      providers: { stt: {}, tts: {} },
      vad: new LoudnessVAD(),
      pipeline,
    } as unknown as VoiceAgentStartOptions);

    await expect(start).rejects.toBe(reached);
    // What LiveKit resolved and reads before each preemptive reply.
    expect(built?.sessionOptions.turnHandling.preemptiveGeneration.enabled).toBe(false);
  });

  it("ends a turn after the agent's turnTaking.pauseMs, else VOICE_ENDPOINTING_MIN_MS, else 300 ms", async () => {
    const reached = new Error("the session was built");
    const minDelayOf = async (extra: Partial<VoiceAgentStartOptions>) => {
      let endpointing: unknown;
      const start = startVoiceAgent({
        room: {},
        roomName: "room-1",
        bundle: {
          runtime: { settings: { s2s: () => undefined }, info: new AgentInfoStore(), waitingLine: () => null, snapshot: () => ({ context: { path: "", title: "" } }) },
          session: { spanAttributes: () => ({}) },
        },
        client: { bind() {} },
        providers: { stt: {}, tts: {} },
        vad: new LoudnessVAD(),
        pipeline: {
          session: (current: VoiceSessionOptions) => {
            endpointing = current.turnHandling?.endpointing;
            return current;
          },
          onSession: () => {
            throw reached;
          },
        },
        ...extra,
      } as unknown as VoiceAgentStartOptions);
      await expect(start).rejects.toBe(reached);
      return endpointing;
    };
    expect(await minDelayOf({ env: {} })).toEqual({ minDelay: 300, maxDelay: 3000 });
    expect(await minDelayOf({ env: { VOICE_ENDPOINTING_MIN_MS: "800" } })).toEqual({ minDelay: 800, maxDelay: 3000 });
    expect(await minDelayOf({ env: { VOICE_ENDPOINTING_MIN_MS: "800" }, turnTaking: { endOfTurn: "pause", pauseMs: 450 } })).toEqual({
      minDelay: 450,
      maxDelay: 3000,
    });
  });

  // A final at every pause would start a whole Curb turn, tools included, on each one.
  it("keeps LiveKit's early replies off whatever ends the turn", async () => {
    const reached = new Error("the session was built");
    const turnHandlingOf = async (extra: Partial<VoiceAgentStartOptions>) => {
      let turnHandling: VoiceSessionOptions["turnHandling"];
      const start = startVoiceAgent({
        room: {},
        roomName: "room-1",
        bundle: {
          runtime: { settings: { s2s: () => undefined }, info: new AgentInfoStore(), waitingLine: () => null, snapshot: () => ({ context: { path: "", title: "" } }) },
          session: { spanAttributes: () => ({}) },
        },
        client: { bind() {} },
        providers: { stt: {}, tts: {} },
        vad: new LoudnessVAD(),
        env: {},
        pipeline: {
          session: (current: VoiceSessionOptions) => {
            turnHandling = current.turnHandling;
            return current;
          },
          onSession: () => {
            throw reached;
          },
        },
        ...extra,
      } as unknown as VoiceAgentStartOptions);
      await expect(start).rejects.toBe(reached);
      return turnHandling;
    };
    for (const turnTaking of [undefined, { endOfTurn: "auto" as const }, { endOfTurn: "pause" as const }, { endOfTurn: kugelaudio.turn() }]) {
      const turnHandling = await turnHandlingOf(turnTaking ? { turnTaking } : {});
      expect(turnHandling).toMatchObject({
        turnDetection: "vad",
        // A reply stops on 224 ms of the caller's speech (seven detector frames), not on a burst.
        interruption: { mode: "vad", minDuration: 224 },
        endpointing: { minDelay: 300, maxDelay: 3000 },
        preemptiveGeneration: { enabled: false },
      });
    }
  });
});
