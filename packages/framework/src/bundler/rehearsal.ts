import { EventEmitter } from "node:events";
import { stt, telemetry, tokenize, tts, type VAD } from "@livekit/agents";
import { AudioFrame } from "@livekit/rtc-node";
import { context, createContextKey, ProxyTracerProvider } from "@opentelemetry/api";
import { createElement } from "react";
import type { WebSocket } from "ws";
import { AgentSession } from "../agent-session.js";
import { Agent, SystemPrompt } from "../components.js";
import {
  RELAY_CALLER_SAMPLE_RATE,
  RELAY_STREAM,
  RELAY_VOICE_SAMPLE_RATE,
  type RelayAgentMessage,
  type RelayRoomMessage,
} from "../relay-wire.js";
import { AgentSiteRuntime } from "../runtime.js";
import { logError, muteInfoLogs } from "../server/log.js";
import { startVoiceAgent } from "../server/voice/livekit-host/host.js";
import { openRelayCall } from "../server/voice/relay-host/relay-call-room.js";
import type { WarmVoiceRunner } from "./direct-join.js";

/**
 * Practice calls: a runner whose memory a host is about to save serves a few calls of its own
 * before it says `ready`.
 *
 * The first call a process serves runs the whole voice path cold: every function on it is still
 * to be compiled, and LiveKit sets itself up as it goes. A caller would wait for that. A practice
 * call runs the same code (`openRelayCall`, `startVoiceAgent`, LiveKit's own `AgentSession`), so
 * every runner restored from the saved memory starts its first call with that work done. A runner
 * that is not being saved would only make its own first caller wait for the practice.
 *
 * Nothing of the project runs in one, and nothing leaves the process: the agent is a single line
 * of text, its model and voice are made here, and the relay is an object in memory. It keeps no
 * record, starts no trace and prints no call lines.
 */

/** The first practice call saves nearly all of it. More than a few save nothing measurable. */
const PRACTICE_CALLS = 3;
/** A practice call takes about half a second, nearly all of it LiveKit's fixed wait at a call's end.
 * One that hangs must not keep the runner from saying ready. */
const PRACTICE_TIMEOUT_MS = 20_000;
/** How long a call that was given up may take to hang up, so that it is not saved with the runner. */
const HANG_UP_MS = 2_000;
const LINE = "Hello, how can I help you today?";
const FRAME_MS = 20;

/** The key OpenTelemetry's SDK reads to start no span (`suppressTracing` in `@opentelemetry/core`). */
const SUPPRESS_TRACING = createContextKey("OpenTelemetry SDK Context Key SUPPRESS_TRACING");

/** LiveKit starts some spans outside the active context, where that key does not reach, so its tracer
 * gets a provider that records nothing until the returned function is called. */
function silenceLiveKitTracer(): () => void {
  const provider = telemetry.tracer.getProvider();
  telemetry.tracer.setProvider(new ProxyTracerProvider());
  return () => telemetry.tracer.setProvider(provider);
}

/** The relay's end of the socket: one person in the room, who says nothing. */
class PracticeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  private spoke = false;
  private finish!: () => void;
  /** The agent has said its line and listens again. Hanging up earlier would cut the reply, which
   * LiveKit waits half a second for. */
  readonly lineSaid = new Promise<void>((resolve) => (this.finish = resolve));

  constructor() {
    super();
    const caller = { identity: "practice", kind: 0, attributes: {} };
    setImmediate(() => this.tell({ type: "joined", room: "practice", participants: [caller] }));
  }
  private tell(message: RelayRoomMessage): void {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
  /** `ms` of the caller's silent microphone. */
  microphone(ms: number): void {
    const frame = Buffer.alloc(1 + ((RELAY_CALLER_SAMPLE_RATE * FRAME_MS) / 1000) * 2);
    frame[0] = RELAY_STREAM.main;
    for (let sent = 0; sent < ms; sent += FRAME_MS) this.emit("message", Buffer.from(frame), true);
  }
  send(data: unknown): void {
    if (typeof data !== "string") {
      this.spoke = true;
      return;
    }
    const message = JSON.parse(data) as RelayAgentMessage;
    // A real page says when it has played a line.
    if (message.type === "audio_flush") setImmediate(() => this.tell({ type: "playout_done", playedMs: FRAME_MS }));
    if (message.type === "agent_state" && message.state === "listening" && this.spoke) this.finish();
  }
  ping(): void {}
  close(): void {
    this.readyState = 3;
  }
  terminate(): void {
    this.close();
  }
}

class PracticeLine extends tts.ChunkedStream {
  label = "curb.PracticeLine";
  protected async run(): Promise<void> {
    const samples = (RELAY_VOICE_SAMPLE_RATE * FRAME_MS) / 1000;
    this.queue.put({
      requestId: "practice",
      segmentId: "practice",
      frame: new AudioFrame(new Int16Array(samples), RELAY_VOICE_SAMPLE_RATE, 1, samples),
      final: true,
    });
  }
}

/** One frame of silence for every line. */
class PracticeVoice extends tts.TTS {
  label = "curb.PracticeVoice";
  constructor() {
    super(RELAY_VOICE_SAMPLE_RATE, 1, { streaming: false });
  }
  synthesize(text: string): tts.ChunkedStream {
    return new PracticeLine(text, this);
  }
  stream(): tts.SynthesizeStream {
    throw new Error("the practice voice does not stream");
  }
}

/** Reads the microphone and never hears a word. */
class PracticeListening extends stt.SpeechStream {
  label = "curb.PracticeListening";
  protected async run(): Promise<void> {
    while (!(await this.input.next()).done);
  }
}

class PracticeEars extends stt.STT {
  label = "curb.PracticeEars";
  constructor() {
    super({ streaming: true, interimResults: true });
  }
  protected _recognize(): Promise<stt.SpeechEvent> {
    throw new Error("the practice speech-to-text only streams");
  }
  stream(): stt.SpeechStream {
    return new PracticeListening(this);
  }
}

/** Rejects once the practice is given up. */
function givenUp(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

async function practiceCall(vad: VAD, signal: AbortSignal): Promise<void> {
  const socket = new PracticeSocket();
  const relay = await openRelayCall("curb-relay+ws://practice", "practice", {
    connect: () => socket as unknown as WebSocket,
  });
  try {
    const runtime = new AgentSiteRuntime(createElement(Agent, null, createElement(SystemPrompt, null, "Greet the caller.")));
    const answer = { text: LINE, toolCalls: [] };
    const session = new AgentSession(runtime, async () => answer, {
      streamLlm: async function* () {
        yield { delta: LINE, text: LINE };
        return answer;
      },
    });
    const call = await startVoiceAgent({
      room: relay.room,
      roomName: relay.name,
      bundle: { runtime, session },
      client: { bind: () => {}, detach: () => {} },
      firstTurn: "agent",
      providers: {
        stt: new PracticeEars(),
        tts: new tts.StreamAdapter(new PracticeVoice(), new tokenize.basic.SentenceTokenizer()),
        descriptors: runtime.settings.current(),
      },
      vad,
    });
    try {
      socket.microphone(100);
      await Promise.race([socket.lineSaid, givenUp(signal)]);
    } finally {
      await call.close();
    }
  } finally {
    await relay.disconnect();
  }
}

/** Set to `1` by a host that saves this process's memory once it says `ready`. */
export const SNAPSHOT_SAVE_VAR = "CURB_RUNTIME_SNAPSHOT_SAVE";

/**
 * Runs the practice calls on a runner that has finished its warmup. Never rejects: a runner that
 * could not practise answers its calls as well as one that did, only its first one later.
 */
export async function rehearse(
  warm: Pick<WarmVoiceRunner, "vad" | "settings">,
  options: { call?: (vad: VAD, signal: AbortSignal) => Promise<void>; timeoutMs?: number } = {},
): Promise<void> {
  // An `<Agent s2s>` call takes another path, which needs its provider.
  if (warm.settings === null) return;
  const call = options.call ?? practiceCall;
  const timeoutMs = options.timeoutMs ?? PRACTICE_TIMEOUT_MS;
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(new Error(`not done after ${timeoutMs} ms`)), timeoutMs);
  let hangUpTimer: ReturnType<typeof setTimeout> | undefined;
  const unmute = muteInfoLogs();
  const traceAgain = silenceLiveKitTracer();
  const practice = context.with(context.active().setValue(SUPPRESS_TRACING, true), async () => {
    for (let done = 0; done < PRACTICE_CALLS && !giveUp.signal.aborted; done += 1) await call(warm.vad, giveUp.signal);
  });
  try {
    await Promise.race([practice, givenUp(giveUp.signal)]);
  } catch (error) {
    logError("voice", `the practice call before ready failed: ${error instanceof Error ? error.message : String(error)}`);
    // The memory is saved at `ready`: a call still up then would be in every restored runner.
    const waited = new Promise<void>((resolve) => (hangUpTimer = setTimeout(resolve, HANG_UP_MS)));
    await Promise.race([practice.catch(() => {}), waited]);
  } finally {
    clearTimeout(timer);
    clearTimeout(hangUpTimer);
    traceAgain();
    unmute();
  }
}
