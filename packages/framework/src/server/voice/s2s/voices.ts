/**
 * What differs between speech-to-speech models: the one place that knows a provider or protocol.
 *
 * Every model gets the same call (`call.ts`) and hands work over in the way its protocol has. OpenAI
 * Live delegates, by itself, to the client. Realtime has no such thing, so it gets one tool, whose
 * call is the same handover: the model still picks no tool of the agent's and fills no arguments.
 */

import { llm } from "@livekit/agents";
import type { AudioFrame } from "@livekit/rtc-node";
import { GPTLiveModel, GPTLiveSession } from "@livekit/agents/llm/openai_realtime/gpt_live_model";
import { RealtimeModel } from "@livekit/agents/llm/openai_realtime/realtime_model";
import { z } from "zod";
import { hostKeyPendingFix, kugelaudioS2sBase, s2sKey, type Env } from "../../../provider-keys.js";
import type { S2sDescriptor } from "../../../providers.js";
import type { VoiceBackChannel } from "./back-office.js";

/** What a model tells the call, and what the call gives it. */
export type S2sHooks = {
  delegated: (id: string, words: string) => void;
  asked: (request: string) => Promise<string>;
  /** Have the model speak now, from these instructions. */
  say: (instructions: string) => void;
  /** The model keeps dropping the call: end it. */
  lost: () => void;
  /** The caller's microphone started (true) or stopped (false) carrying speech. Reported where the
   * protocol has no speech events of its own before the transcript, which may come only once the
   * caller's line is over. */
  callerAudio: (speaking: boolean) => void;
};

/** Quiet this long ends a burst of the caller's speech: the pause that ends a caller's line on OpenAI Live. */
export const CALLER_PAUSE_MS = 800;

/** Tells `hooks.callerAudio` when the caller starts and stops speaking, from the level of their
 * audio against the noise floor it learns, so a noisy line is not taken for speech. */
function callerAudioWatch(hooks: S2sHooks): (frame: AudioFrame) => void {
  const gate = new llm.AdaptiveNoiseGate({ minSilenceDuration: CALLER_PAUSE_MS });
  let speaking = false;
  return (frame) => {
    const now = gate.update(frame);
    if (now === speaking) return;
    speaking = now;
    hooks.callerAudio(now);
  };
}

export type S2sVoice = {
  model: GPTLiveModel | RealtimeModel;
  tools: llm.ToolContext | undefined;
  /** Curb's way to tell the model something it did not ask for. */
  channel: () => VoiceBackChannel | null;
};

/** Reconnects a call survives within `RECONNECT_WINDOW_MS`. */
const MAX_RECONNECTS = 3;
const RECONNECT_WINDOW_MS = 60_000;

/** The model's connection. The key goes to the model's constructor as read from the call's
 * environment, under the name `apiKeyEnv` gives it (KUGELAUDIO_API_KEY for KugelAudio Fluid, which
 * connects to KugelAudio's API unless `baseURL` names another endpoint). */
export function endpoint(descriptor: S2sDescriptor, env: Env): { apiKey: string; baseURL?: string } {
  const key = s2sKey(descriptor);
  const apiKey = key.read(env);
  if (!apiKey) {
    const fix =
      descriptor.provider === "kugelaudio"
        ? (hostKeyPendingFix(env) ?? "run `npx curb login`, or set KUGELAUDIO_API_KEY.")
        : "run curb check.";
    throw new Error(`curb: <Agent s2s> on ${descriptor.provider} has no ${key.name}: ${fix}`);
  }
  const baseURL = descriptor.options.baseURL ?? (descriptor.provider === "kugelaudio" ? kugelaudioS2sBase(env) : undefined);
  return { apiKey, ...(baseURL ? { baseURL } : {}) };
}

export type S2sConnOptions = { maxRetry: number; retryIntervalMs: number; timeoutMs: number };

export function s2sVoice(descriptor: S2sDescriptor, env: Env, hooks: S2sHooks, connOptions?: S2sConnOptions): S2sVoice {
  const connection = endpoint(descriptor, env);
  const { model, voice } = descriptor.options;
  const named = { ...(model ? { model } : {}), ...(voice ? { voice } : {}) };

  if (descriptor.protocol === "realtime") {
    const tools = new llm.ToolContext({
      ask_back_office: llm.tool({
        description: "Hand over anything that needs the back office, and the end of the call when the caller is finished. It answers with what to tell the caller.",
        parameters: z.object({ request: z.string().describe("What the caller wants.") }),
        execute: ({ request }) => hooks.asked(request),
      }),
    });
    return {
      model: new RealtimeModel({ ...connection, ...named }),
      tools,
      channel: () => ({ appendCommentary: (text) => hooks.say(`Tell the caller, in your own words: ${text}`) }),
    };
  }

  let live: VoiceBackChannel | null = null;
  const attach = (session: GPTLiveSession) => {
    live = session;
    session.on("delegation_created", ({ id, pendingTranscript }) => hooks.delegated(id, pendingTranscript));
    // LiveKit clears its retries whenever a session starts, so a session that starts and fails
    // reconnects with no limit and no backoff while the caller hears nothing.
    const reconnects: number[] = [];
    session.on("session_reconnected", () => {
      const now = Date.now();
      reconnects.push(now);
      if (reconnects.filter((at) => now - at < RECONNECT_WINDOW_MS).length > MAX_RECONNECTS) hooks.lost();
    });
  };
  // Live reports a caller's speech only with its transcript, so the call watches the audio itself.
  class WatchedLiveSession extends GPTLiveSession {
    private readonly watchCaller = callerAudioWatch(hooks);
    private expectsReply = false;

    constructor(model: GPTLiveModel) {
      super(model);
      if (descriptor.options.verbatim !== true) return;
      // LiveKit's append has no argument for `expects_reply`, and it builds the event inside.
      const session = this as unknown as { queueEvent: (event: Record<string, unknown>, ...rest: unknown[]) => void };
      const queue = session.queueEvent.bind(this);
      session.queueEvent = (event, ...rest) =>
        queue(this.expectsReply && event.type === "session.commentary.append" ? { ...event, expects_reply: true } : event, ...rest);
    }

    override appendCommentary(text: string, options: { delegationId?: string | null; expectsReply?: boolean } = {}): void {
      this.expectsReply = options.expectsReply === true;
      try {
        super.appendCommentary(text, options);
      } finally {
        this.expectsReply = false;
      }
    }

    override pushAudio(frame: AudioFrame): void {
      this.watchCaller(frame);
      super.pushAudio(frame);
    }
  }
  class AttachedLiveModel extends GPTLiveModel {
    override session(): GPTLiveSession {
      const session = new WatchedLiveSession(this);
      attach(session);
      return session;
    }
  }
  return {
    model: new AttachedLiveModel({ ...connection, ...named, delegation: "client", ...(connOptions ? { connOptions } : {}) }),
    tools: undefined,
    channel: () => live,
  };
}
