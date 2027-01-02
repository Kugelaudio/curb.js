/**
 * LiveKit-backed voice host: the agent participant of one live call.
 *
 * THE voice session of every route: `curb dev`, `curb start` and the built artifact's
 * worker, direct-join and managed modes all run {@link startLivekitVoiceAgent}. A project
 * carries no session code of its own; its voice settings are `<Agent>` props.
 *
 * Voice is an I/O modality of the SAME conversation the connection's chat
 * uses — the host is handed the connection's session bundle and never builds
 * its own. The LiveKit `AgentSession` owns audio, VAD, endpointing and
 * barge-in; curb owns the LLM loop via {@link CurbVoiceAgent}, which drives
 * `bundle.session.runTurnStream(text, { spoken: true })` so spoken turns get
 * the framework's spoken-reply rules on top of the one authored prompt.
 *
 * Kept curb semantics on top of the LiveKit backbone:
 * - the opening (`call-opening.ts`): the caller's `caller.*` info, then for
 *   `firstTurn: "agent"` a greeting that cannot be interrupted, or for
 *   `firstTurn: { say }` the conversation's fixed first line, spoken as written
 *   with no model call and no interruption.
 * - skip_turn: the model's zero-reply turn (llmNode emits nothing).
 * - silence follow-up: after skip_turn, continued quiet (2.5s, or 15s when the
 *   caller asked for time) triggers a short check-in via `session.generateReply`
 *   (recorded as a synthetic user message so UIs can hide it).
 * - end_call: the model hangs up itself. The tool is only in context while
 *   this host is attached, and the disconnect waits for the closing line to
 *   finish playing (see `../end-call.ts`).
 * - handed-off mode (`transfer-handoff.ts`): while a transfer target is in the room the
 *   agent neither listens nor speaks; when the target leaves and the caller stays it resumes
 *   with a system note, or ends the call, as the transfer's `onEnded` decides.
 * - transfer audio (`transfer-audio.ts`): while a phone call is transferred the caller hears
 *   the transfer's announcement, then a ringback until the outcome, on a track of their own.
 * - warm transfer (`warm-consult.ts`): while the person at the transfer number is asked first,
 *   in a consultation room of its own, the caller hears a hold tone and the agent neither
 *   listens nor speaks to them. Once the person is put through, the agent leaves the caller's
 *   room for good and takes no further turn; the session itself ends only when its host ends
 *   it, since the caller and the person are still talking.
 * - typed input mid-call: `handle.sendText` feeds a typed message through
 *   the same pipeline, so the reply is spoken like any other.
 * - clip mapping: each transcript message is annotated with the clip
 *   ordinals of the audio that produced it (exact STT input / TTS output),
 *   served by the dev server's GET /voice/clip route.
 */

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { initializeLogger, voice, type VAD } from "@livekit/agents";
import { ParticipantKind, type AudioFrame } from "@livekit/rtc-node";
import * as silero from "@livekit/agents-plugin-silero";
import type { AgentSessionBundle } from "../../connection.js";
import type { VoiceCallRoom } from "../call-room.js";
import type { CallReporter } from "../../../hosted/call-reporter.js";
import {
  buildVoiceProviders,
  buildVoiceStt,
  buildVoiceTts,
  type VoiceProviders,
} from "../providers.js";
import { resolveTurnTaking } from "../turn-taking.js";
import { logError, logInfo } from "../../log.js";
import { isPhoneCall } from "../../../phone-call.js";
import { AGENT_FIRST_TURN_PROMPT, createCallOpening, runOpeningStep } from "./call-opening.js";
import { EMPTY_ROOM_GRACE_MS, createCallerWatchdog } from "./caller-watchdog.js";
import { createEchoGuard, VAD_INTERRUPTION_MS } from "./echo-guard.js";
import { createGuardTrace } from "../guard-trace.js";
import { bothGuards, createNoiseGuard, type NoiseGuardOptions } from "./noise-guard.js";
import { createSilenceFollowup, skipFollowupDelayMs } from "./silence-followup.js";
import type {
  VoiceSessionHandle,
  VoiceSessionStartOptions,
} from "../orchestration.js";
import { createEndCallHangup, type SpokenReply } from "../end-call.js";
import { ConversationClips } from "./clip-store.js";
import { CurbLLMStub, CurbVoiceAgent, noPreemptiveGeneration } from "./curb-agent.js";
import { voiceAgentClass, voiceSessionOptions } from "./pipeline.js";
import { createWaitingLine, hearCaller } from "./waiting-line.js";
import { waitingWording } from "./waiting-lines.js";
import { createProviderSwitch } from "./provider-swap.js";
import { attachTransferAudio } from "../../../blocks/transfer-call/index.js";
import { attachWarmTransferHost } from "../../../blocks/transfer-call/warm.js";
import { callTraceOf } from "../../../call-trace.js";
import { warmLlmSdk } from "../../../llm/ai-sdk.js";
import { traceCall } from "../call-tracing.js";
import { livekitCallRoom } from "./livekit-call-room.js";
import { startS2sCall } from "../s2s/call.js";
import { tellCallerCallFailed, watchFailedCall } from "./failed-call.js";
import { createTransferAudio, synthesizedFrames } from "./transfer-audio.js";
import { reportVoiceLatencies } from "./latency.js";
import { watchFirstAgentAudio, type StartedReply } from "./first-audio.js";
import { createReplyAudio } from "./reply-audio.js";
import { createReplyCuts } from "./reply-cut.js";
import { createWarmTransferHost, openConsultLeg } from "./warm-consult.js";
import {
  TRANSFER_ENDED_PROMPT,
  callerSide,
  createTransferHandoff,
  isTransferTarget,
  settleTransferEnded,
} from "./transfer-handoff.js";
import { decideTransferEnded, moveTrackedTransfer } from "../../../blocks/transfer-call/ended.js";

// agents-js asserts its logger exists before any session work; the worker
// CLI normally does this — we host sessions directly, so do it here.
initializeLogger({ pretty: false, level: process.env.LIVEKIT_AGENTS_LOG_LEVEL ?? "warn" });

// The rtc-node NATIVE logger (pino "lk-rtc") is separate, defaults to debug,
// and prints raw JSON lines into dev logs. It exposes no level API and its
// exports map hides the module — resolve the file directly; the package's own
// relative imports share the instance, so setting the level here quiets it.
try {
  const require = createRequire(import.meta.url);
  const distDir = dirname(require.resolve("@livekit/rtc-node"));
  const { log } = (await import(pathToFileURL(join(distDir, "log.js")).href)) as {
    log: { level: string };
  };
  log.level = process.env.LIVEKIT_RTC_LOG_LEVEL ?? "warn";
} catch {
  // KEEP-JUSTIFIED: cosmetic log-noise control over a private module path —
  // an rtc-node layout change must not break voice, it only gets noisier.
}

/** Synthetic input for the silence follow-up (same contract as before). */
const SILENCE_FOLLOWUP_PROMPT =
  "(The user has said nothing since you skipped your turn. If what they said before holds a request or a question you have not answered, answer it now, without mentioning the silence. Otherwise check in with one short, natural line — vary it, never reuse an earlier check-in: if they had asked you to wait, something like \"No rush — I'm here.\", else something like \"Still there?\". Do not call skip_turn.)";
/** The check-in after a skipped turn while a tool's result is still untold. */
const OWED_ANSWER_PROMPT =
  "(The user has said nothing since you skipped your turn, and they have not heard the result of your last tool call. Tell them that result now, without mentioning the silence, unless they said they no longer want it. Do not call skip_turn, and do not run that tool again.)";

/**
 * How long the agent waits for a caller who has never arrived.
 *
 * A SEPARATE, LONGER DEADLINE, because "left" and "never came" are different situations.
 * Fifteen seconds is a sensible pause after a known participant disappears; applied to the
 * initial wait it would hang up on anyone whose browser is slow to negotiate ICE.
 *
 * WITHOUT THIS THE RUNNER WAITS FOREVER. The empty-room timer below is armed only by
 * `ParticipantDisconnected`, so a caller who never connects never disconnects, and nothing
 * ever starts it: the agent sits in an empty room holding a session — and, on a hosted
 * platform, a capacity slot — until something outside kills it. Measured, not theorised:
 * five runners were found alive with 5 to 9 minutes of uptime, each logging `agent joined
 * room` and no participant, on a platform whose only remaining backstop was the
 * capacity-reservation ceiling.
 */
const NO_CALLER_GRACE_MS = 60_000;

/** How long a session stays open after its agent left the call a warm transfer put through,
 * when no host ends it: longer than a phone call lasts, so a call still going on is never ended
 * by it, and finite, so a host that never ends the session does not hold its slot for good. */
export const LEFT_CALL_CLOSE_AFTER_MS = 4 * 60 * 60_000;

/**
 * What a warm (managed) runner hands a call instead of building it on the call path.
 *
 * Every field is optional and absent on `curb dev` and the cold hosted path, which then
 * build exactly what they always built, in the order they always built it.
 */
export type LivekitVoiceStartOptions = VoiceSessionStartOptions & {
  /** Silero VAD loaded once before `ready`. Shared: each session opens its own stream. */
  vad?: VAD;
  /** STT/TTS already built for THIS call, connecting while the room was. If the
   * conversation's settings differ by the time the session starts, the call swaps at once. */
  providers?: VoiceProviders;
  /** Called once, on the monotonic clock, when the first agent audio frame is published
   * (`first-audio.ts`, which also writes `curb.agent_audio_started` to the call's record). */
  onFirstAudio?: (monotonicMs: number) => void;
  /** Keeps quieter speech further from the microphone from stopping the agent (noise-guard.ts),
   * with its defaults when `true`. Off unless set here or by `VOICE_NOISE_GUARD=1`. */
  noiseGuard?: boolean | NoiseGuardOptions;
};

/** Loads the VAD model. The expensive step a warm runner moves before `ready`. */
export function loadSileroVad(): Promise<VAD> {
  return silero.VAD.load({
    // The Node plugin takes milliseconds. Require sustained speech before opening a turn.
    minSpeechDuration: 150,
    minSilenceDuration: 200,
    activationThreshold: 0.55,
  });
}

/** The reply being spoken, as a graceful close sees it. LiveKit's `SpeechHandle` fits. */
export type PlayingReply = SpokenReply & {
  /** True once the reply has finished playing or was cut short. */
  done(): boolean;
};

/**
 * Wait for the current reply to finish playing, but never longer than `graceMs`.
 *
 * Returns `idle` without waiting when there is no grace or nothing left to play,
 * `played` when the reply finished inside the grace, and `timed-out` otherwise.
 */
export async function waitForCurrentReply(
  reply: PlayingReply | null,
  graceMs: number,
): Promise<"idle" | "played" | "timed-out"> {
  if (!(graceMs > 0) || reply === null || reply.done()) return "idle";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timed-out">((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout("timed-out"), graceMs);
  });
  try {
    return await Promise.race([reply.waitForPlayout().then(() => "played" as const), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** Run the voice session on an already-connected agent room until it empties.
 * Returns a handle for explicit teardown. */
export function startLivekitVoiceAgent(options: LivekitVoiceStartOptions): Promise<VoiceSessionHandle> {
  return startVoiceAgent({ ...options, room: livekitCallRoom(options.room, options.roomName) });
}

/** {@link LivekitVoiceStartOptions} on any transport: a LiveKit room or the page's socket. */
export type VoiceAgentStartOptions = Omit<LivekitVoiceStartOptions, "room"> & {
  room: VoiceCallRoom;
  /** Internal timing overrides for speech-to-speech tests. */
  s2sTimings?: {
    answerWindowMs?: number;
    goodbyeStoppedMs?: number;
    connOptions?: { maxRetry: number; retryIntervalMs: number; timeoutMs: number };
  };
};

/** Run the voice session on a call (see `../call-room.ts`) until it empties. Returns a
 * handle for explicit teardown. */
export function startVoiceAgent(options: VoiceAgentStartOptions): Promise<VoiceSessionHandle> {
  return traceCall(options, startVoiceCall);
}

/** The session itself, inside the call's trace (`../call-tracing.ts`). */
async function startVoiceCall(options: VoiceAgentStartOptions): Promise<VoiceSessionHandle> {
  // `<Agent s2s>`: the model is the whole voice, so that call shares nothing below (see `../s2s/`).
  if (options.bundle.runtime.settings.s2s()) return startS2sCall(options);
  // Preload the LLM SDK modules in the background while the call opens and greets.
  const initialLlm = options.bundle.runtime.settings.current?.()?.llm;
  if (initialLlm) void warmLlmSdk(initialLlm);
  // The caller's app may already be talking to the agent: serve it before the slow part
  // (providers, VAD) rather than after.
  options.client.bind(options.bundle.runtime);

  // A warm runner hands both in; everything else builds them here from the conversation's
  // effective settings (`<Agent stt tts>`, the active `<Skill>`'s override).
  const initialProviders: VoiceProviders =
    options.providers ??
    (await buildVoiceProviders({
      settings: options.bundle.runtime.settings.current(),
      env: options.env,
      endOfTurn: options.turnTaking?.endOfTurn,
    }));
  try {
    return await startCascadedCall(options, initialProviders);
  } catch (error) {
    if (!options.providers) {
      const cleanup = await Promise.allSettled(
        [initialProviders.stt, initialProviders.tts].map(async (provider) => provider.close?.()),
      );
      for (const result of cleanup) {
        if (result.status === "rejected") {
          logError("voice", `closing speech providers after startup failed for ${options.roomName}: ${String(result.reason)}`);
        }
      }
    }
    throw error;
  }
}

async function startCascadedCall(
  options: VoiceAgentStartOptions,
  initialProviders: VoiceProviders,
): Promise<VoiceSessionHandle> {
  const env = options.env ?? process.env;
  const turnTaking = resolveTurnTaking(options.turnTaking, env);
  // Mutable: the connection swaps in a rebuilt bundle on rewind; every
  // handler reads it at call time.
  let bundle = options.bundle;
  const clientMessages = options.client;
  const clips = new ConversationClips();
  // Clip mapping: user clips close one per STT final; a committed turn may
  // merge several finals, so each turn claims the ordinal range it consumed.
  let finalsSeen = 0;
  let finalsConsumed = 0;
  // Assistant clips close one per spoken reply (conversation_item_added).
  let assistantClipsSeen = 0;
  // Typed messages injected via sendText — distinguished from STT turns so
  // they don't claim user audio clips.
  const pendingTyped: string[] = [];

  const { stt, tts } = initialProviders;
  const vad = options.vad ?? (await loadSileroVad());

  const room = options.room;

  let session: voice.AgentSession | null = null;
  // What a phone caller hears while their call is transferred: the announcement, then a
  // ringback until the outcome. On a track of its own; see transfer-audio.ts.
  const transferAudio = createTransferAudio({
    publish: () => room.publishTransferTrack(),
    synthesize: (text) => {
      // Spoken outside any reply, like the fixed first line, so it is reported here.
      options.reporter?.turn({ speaker: "agent", text, final: true });
      return synthesizedFrames(providerSwitch.current().tts, text);
    },
    log: (message) => logError("voice", `${options.roomName}: transfer audio: ${message}`),
  });
  // The note the agent last resumed with after a transfer, so its turn reads as synthetic.
  let transferPrompt = TRANSFER_ENDED_PROMPT;
  // A transfer's onEnded that failed, or whose goodbye did not play: logged and in the record.
  const reportTransferEnded = (message: string) => {
    logError("voice", `${options.roomName}: ${message}`);
    options.reporter?.event("error", { kind: "transfer_ended", message });
  };
  // Handed-off mode: a transfer target is on the call, so the agent neither listens nor
  // speaks until it leaves while the caller stays; then the transfer's onEnded decides.
  // See transfer-handoff.ts and blocks/transfer-call/ended.ts.
  const handoff = createTransferHandoff({
    participants: () => room.participants(),
    pause: () => {
      silence.cancel();
      waitingLine?.hush();
      // The target is on the line: the ringback is over even before the outcome arrives.
      transferAudio.stop();
      const active = session;
      if (!active) return;
      active.input.setAudioEnabled(false);
      active.output.setAudioEnabled(false);
      // A reply already playing would talk over the caller and the target.
      if (active.agentState === "speaking") active.interrupt({ force: true });
      options.reporter?.event("transfer_handed_off", {});
      callTraceOf(bundle.runtime.info)?.transferHandedOff();
      warmHost.handedOff();
    },
    resume: () => {
      const active = session;
      if (!active) return;
      // The agent stays quiet until the transfer's onEnded decided (a function gets at most
      // TRANSFER_ENDED_TIMEOUT_MS); without one this resolves at once with `continue`.
      void settleTransferEnded(() => decideTransferEnded(bundle.runtime.info, { error: reportTransferEnded }), {
        stale: () => closing !== null || leaving !== null || handoff.handedOff() || callerSide(room.participants()).length === 0,
        resume: (prompt) => {
          active.input.setAudioEnabled(true);
          active.output.setAudioEnabled(true);
          options.reporter?.event("transfer_resumed", {});
          callTraceOf(bundle.runtime.info)?.transferEnded("resumed");
          transferPrompt = prompt;
          active.generateReply({ userInput: prompt });
        },
        sayGoodbye: (goodbye) => transferAudio.announce(goodbye),
        endCall: () => {
          options.reporter?.event("transfer_ended_call", {});
          callTraceOf(bundle.runtime.info)?.transferEnded("ended_call");
          closeFromRoom();
        },
        log: (message) => logInfo("voice", `${options.roomName}: ${message}`),
        error: reportTransferEnded,
      }).catch((error: unknown) => {
        // KEEP-JUSTIFIED: runs outside the room event that started it, and even the recovery
        // failed; the cause is logged and the call stays up for the caller to end.
        const message = error instanceof Error ? error.message : String(error);
        logError("voice", `${options.roomName}: taking the call back after a transfer failed: ${message}`);
      });
    },
    log: (message) => logInfo("voice", `${options.roomName}: ${message}`),
  });
  const silence = createSilenceFollowup({
    delayMs: skipFollowupDelayMs(env, false),
    handedOff: () => handoff.handedOff(),
    callerAway: () => callerSide(room.participants()).length === 0,
    reply: () => session?.generateReply({ userInput: bundle.session.answerOwed ? OWED_ANSWER_PROMPT : SILENCE_FOLLOWUP_PROMPT }),
    onError: (error) => {
      const detail = error instanceof Error ? error.message : String(error);
      logError("voice", `${options.roomName}: silence check-in failed: ${detail}`);
    },
  });

  // A warm transfer asks the person at the number first, in a room of its own (warm-consult.ts).
  const warmHost = createWarmTransferHost({
    hold: () => transferAudio.hold(),
    pause: () => {
      // The transfer runs inside the agent's turn: a caller speaking now would interrupt it.
      silence.cancel();
      session?.input.setAudioEnabled(false);
      return () => {
        // Handed off, the target is on the line and the hand-off decides when the agent is back.
        if (closing !== null || handoff.handedOff()) return;
        session?.input.setAudioEnabled(true);
      };
    },
    ask: (request, signal) => bundle.session.ask(request, signal),
    leave: () => leave(),
    openConsult: (ticket, transferId) =>
      openConsultLeg({
        ticket,
        transferId,
        settings: bundle.runtime.settings.current(),
        vad,
        env,
        log: (message) => logError("voice", `${options.roomName}: consultation ${transferId}: ${message}`),
      }),
  });

  /** The speech LiveKit created last, and the one the newest turn ran on. */
  let newestSpeech: voice.SpeechHandle | null = null;
  let turnSpeech: voice.SpeechHandle | null = null;

  /** One spoken turn on the shared session. Typed and synthetic inputs claim
   * no user clips; STT turns claim the final ordinals they merged. */
  async function* runCurbTurn(userText: string, signal: AbortSignal) {
    const typedAt = pendingTyped.indexOf(userText);
    const typed = typedAt >= 0;
    if (typed) pendingTyped.splice(typedAt, 1);
    const synthetic =
      userText === SILENCE_FOLLOWUP_PROMPT ||
      userText === OWED_ANSWER_PROMPT ||
      userText === AGENT_FIRST_TURN_PROMPT ||
      userText === transferPrompt;
    const from = finalsConsumed;
    const to = finalsSeen - 1;
    if (!typed && !synthetic) finalsConsumed = finalsSeen;
    // The last turn's reply was cut: when none of its audio could have reached the caller, what it
    // answers is still owed and the transcript says they heard none of it. LiveKit may report no
    // item for one cut in its first sentence, and can report that speech done only after this turn
    // has run, so the session asks here, as this turn starts. A turn dropped while it waits never
    // asks: its speech is not the last turn's, and the next turn still reports on the one before.
    const speech = newestSpeech;
    const cutReply = () => {
      const before = turnSpeech;
      turnSpeech = speech;
      if (!before || before === speech || !before.interrupted) return undefined;
      return replyAudio.reached(before.id) ? "heard" : "unheard";
    };
    try {
      const events = bundle.session.runTurnStream(userText, {
        spoken: true,
        signal,
        // Every reply is reported below, so a read-back is heard only once it played to its end.
        readBackHeardOnPlayout: true,
        cutReply,
        // Joins the call's other timing records: same call id and clock (guard-trace.ts).
        ...(guardTrace ? { voiceTrace: guardTrace } : {}),
        ...(synthetic ? { kind: "synthetic" as const } : {}),
      });
      // Only a caller who just spoke is waiting.
      if (typed || synthetic) waitingLine?.hush();
      yield* waitingLine && !typed && !synthetic ? waitingLine.watch(events, signal) : events;
    } finally {
      if (!typed && !synthetic && to >= from) {
        const ordinals = Array.from({ length: to - from + 1 }, (_, i) => from + i);
        bundle.session.annotateAudio("user", { room: options.roomName, role: "user", ordinals });
      }
    }
  }

  // A browser that changes its audio route lets pieces of the agent's own voice through for a
  // moment; they are not the caller. See echo-guard.ts.
  const noiseGuard = options.noiseGuard ?? env.VOICE_NOISE_GUARD === "1";
  const guardTrace = createGuardTrace();
  room.setGuardTrace?.(guardTrace);
  guardTrace?.("call_start", { room: room.name });
  const echoGuard = createEchoGuard({
    trace: guardTrace,
    playout: {
      // Not what may not be interrupted, the greeting above all.
      hold: () => currentSpeech()?.allowInterruptions === true && room.holdReply?.() === true,
      release: () => room.releaseReply?.(),
    },
    wordsHeard: Boolean(noiseGuard),
    onPhone: () =>
      isPhoneCall(bundle.runtime.info.snapshot()) || callerSide(room.participants()).some((caller) => caller.kind === ParticipantKind.SIP),
  });
  // Nor, on a call that turns it on, are people further away from the caller's microphone
  // (noise-guard.ts).
  // What it hears over a reply goes on that reply's audio, for the call's record.
  const noise = noiseGuard
    ? createNoiseGuard(noiseGuard === true ? {} : noiseGuard, (level) => replyAudio.heard(level), (words) => echoGuard.heardWords(words), guardTrace)
    : null;
  const echo = noise ? bothGuards(echoGuard, noise) : echoGuard;

  // `<Agent waitingLine>`: a short line while a reply takes long (waiting-line.ts). Off, the
  // default, there is none, and nothing of the call differs.
  const waitingTimes = bundle.runtime.waitingLine();
  const waitingLine = waitingTimes && room.playAside
    ? createWaitingLine({
        times: waitingTimes,
        wording: () => waitingWording(bundle.runtime.settings.view()),
        voice: () => providerSwitch.current().tts,
        synthesize: async (text) => {
          const frames: AudioFrame[] = [];
          for await (const frame of synthesizedFrames(providerSwitch.current().tts, text)) frames.push(frame);
          return frames;
        },
        play: (frames) => {
          const aside = room.playAside!(frames);
          if (!aside) return null;
          for (const frame of frames) echoGuard.played(frame);
          const cut = () => {
            aside.cut();
            echoGuard.cutPlayed();
          };
          return { done: aside.done, cut };
        },
        heardAfterMs: () => interruptAfterMs(),
        speech: () => currentSpeech(),
        // Not to a transfer target, over a transfer's announcement or ringback, or to nobody.
        blocked: () =>
          handoff.handedOff() || transferAudio.busy() || session?.output.audioEnabled === false ||
          callerSide(room.participants()).length === 0,
        report: ({ name, data }) => options.reporter?.event(name, data),
        log: (message) => logError("voice", `${options.roomName}: ${message}`),
      })
    : null;

  // Every agent of this call is built here: the first one, and one per provider swap.
  const VoiceAgent = voiceAgentClass(options.pipeline);
  const createAgent = (swap: Pick<ConstructorParameters<typeof CurbVoiceAgent>[0], "id" | "stt" | "tts" | "chatCtx">) =>
    new VoiceAgent({
      // Placeholder only — curb compiles its own system prompt per turn inside
      // runTurnStream; LiveKit's instructions never reach the model.
      instructions: "curb agent (context compiled per turn by the curb runtime)",
      runTurn: (userText, signal) => runCurbTurn(userText, signal),
      clips,
      reporter: options.reporter,
      echo,
      callbacks: { onSkipTurn: (askedToWait) => silence.arm(skipFollowupDelayMs(env, askedToWait, bundle.session.answerOwed)) },
      ...swap,
    });
  const agent = createAgent({ id: "curb_agent_0" });

  const sessionOptions = voiceSessionOptions(
    {
      stt,
      tts,
      vad,
      llm: new CurbLLMStub(),
      turnHandling: {
        turnDetection: "vad",
        // Interruption strategy: plain
        // VAD, not the adaptive ML detector.
        interruption: { mode: "vad", minDuration: VAD_INTERRUPTION_MS },
        // The pause a turn ends after, counted from the caller's last sound. LiveKit also
        // waits for the speech-to-text's final: with `endOfTurn: "pause"` every one of them
        // sends it on a short pause or on the session's flush (`buildVoiceStt`).
        endpointing: {
          minDelay: turnTaking.pauseMs,
          maxDelay: Number(env.VOICE_ENDPOINTING_MAX_MS ?? 3000),
        },
        preemptiveGeneration: noPreemptiveGeneration(),
      },
    },
    options.pipeline,
  );
  const interruptAfterMs = () => sessionOptions.turnHandling?.interruption?.minDuration ?? VAD_INTERRUPTION_MS;
  // Also a detector the project brought itself.
  const sessionVad = sessionOptions.vad ? echo.vad(sessionOptions.vad) : null;
  session = new voice.AgentSession({
    ...sessionOptions,
    ...(sessionVad ? { vad: waitingLine ? hearCaller(sessionVad, waitingLine, interruptAfterMs()) : sessionVad } : {}),
  });
  options.pipeline?.onSession?.({
    session,
    roomName: options.roomName,
    events: voice.AgentSessionEventTypes,
  });

  // Mid-call provider swaps: the tree's effective stt/tts changed (a re-render with another
  // prop, or the active skill switched to one with its own). See provider-swap.ts.
  const providerSwitch = createProviderSwitch({
    session,
    initial: initialProviders,
    initialAgent: agent,
    createAgent,
    build: {
      stt: (descriptor) =>
        buildVoiceStt({ descriptor, env, endOfTurn: turnTaking.endOfTurn }),
      tts: (descriptor) => buildVoiceTts({ descriptor, env }),
    },
    log: (message) => logInfo("voice", `${options.roomName}: ${message}`),
    onError: (error) => {
      const message = error instanceof Error ? error.message : String(error);
      logError("voice", `${options.roomName}: provider swap failed, keeping the current one: ${message}`);
      options.reporter?.event("error", { kind: "provider_swap", message });
    },
  });

  // Any user speech cancels a pending follow-up (they came back on their own);
  // a FINAL closes the current user debug clip (one clip per user message).
  session.on(voice.AgentSessionEventTypes.Close, silence.stop);
  session.on(voice.AgentSessionEventTypes.Close, echo.close);
  const failed = watchFailedCall({
    session,
    events: voice.AgentSessionEventTypes,
    roomName: options.roomName,
    reporter: options.reporter,
  });
  session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (event) => {
    silence.cancel();
    failed.callerTranscribed();
    if (event.transcript.trim()) waitingLine?.callerWords();
    if (event.isFinal) {
      finalsSeen += 1;
      clips.finish("user");
    }
  });
  session.on(voice.AgentSessionEventTypes.UserStateChanged, (event) => {
    if (event.newState === "speaking") {
      silence.cancel();
      waitingLine?.callerSpeaking();
      // Without a detector nothing tells how long they have spoken.
      if (!sessionOptions.vad) waitingLine?.callerHeard();
    } else if (event.oldState === "speaking") {
      // When the caller's last word was, not when the pause after it was noticed.
      waitingLine?.callerStopped(event.speechTimestamp ?? event.createdAt);
    }
  });
  session.on(voice.AgentSessionEventTypes.Close, () => waitingLine?.stop());
  // The opening line's reply, so the first-audio record can say whether the greeting was heard.
  let openingReply: StartedReply | null = null;
  watchFirstAgentAudio(session, {
    reporter: options.reporter,
    onFirstAudio: options.onFirstAudio,
    isOpening: (reply) => reply === openingReply,
  });

  // The caller's info, then the greeting or the fixed first line. The agent may be in the room
  // before its caller (`curb dev`, a hosted runner) or after (a dispatched worker), so both wait
  // for a caller; the opening also waits for the session to run. See call-opening.ts.
  const agentSession = session;
  const opening = createCallOpening({
    firstTurn: options.firstTurn,
    // A transfer target is never the caller.
    participants: () => callerSide(room.participants()),
    ...(options.hostCall ? { hostCall: options.hostCall } : {}),
    ...(options.numberFromPhoneLine ? { numberFromPhoneLine: true } : {}),
    // Read at call time: a rewind swaps the bundle.
    recordCaller: (info) => {
      bundle.session.updateInfo(info);
      // A phone call may be transferred, whether or not its number is known: publish the
      // transfer audio track now, so the phone line has subscribed to it before an
      // announcement's first word plays on it.
      if (isPhoneCall(info)) {
        void transferAudio.prepare().catch((error: unknown) => {
          // KEEP-JUSTIFIED: the call goes on without it; a transfer tries again and logs.
          logError("voice", `${options.roomName}: transfer audio track not published: ${String(error)}`);
        });
      }
    },
    openConversation: () => bundle.session.open(),
    generateReply: (reply) => (openingReply = agentSession.generateReply(reply)),
    // The fixed line never reaches llmNode, which reports the model's turns: it is reported here.
    // Its audio clip and a cut-off reconcile like any reply's (ConversationItemAdded below).
    say: (text, sayOptions) => {
      options.reporter?.turn({ speaker: "agent", text, final: true });
      return (openingReply = agentSession.say(text, sayOptions));
    },
  });
  // Runs inside the call's room events (rtc-node's, on LiveKit), where a throw would escape
  // into its event loop and could end every call this process serves, and once the session starts, where a throw (a
  // `firstTurn: { say }` function that returns no line) would fail a call that can go on.
  const openCall = (step: () => void = () => opening.update()) => runOpeningStep(step, options);
  room.onParticipantConnected(() => (failed.failed() ? failed.end() : openCall()));
  // A caller already in the room is on the conversation before anything else can run.
  openCall();

  // On LiveKit, directly or through a relay that names its track, every reply plays on the same
  // track: `voice_reply_track` names it, and `voice_reply_audio_started` is where on it each reply
  // begins. A reply can start before the
  // track is published (the opening, right after the session starts): its binding, and every
  // later one, waits in reply order until the track is named, and is dropped if it never is.
  let pendingTrackBindings: Promise<void> | undefined;
  const bindReplyTrack = (replyId: string) => {
    if (!room.agentAudioTrackSid) return;
    const sid = pendingTrackBindings ? undefined : room.agentAudioTrackSid();
    if (sid) return void options.reporter?.event("voice_reply_track", { replyId, trackSid: sid });
    if (!room.agentAudioTrackPublished) return;
    const published = room.agentAudioTrackPublished.bind(room);
    const binding = (pendingTrackBindings ?? Promise.resolve())
      .then(published)
      .then((trackSid) => {
        if (trackSid) options.reporter?.event("voice_reply_track", { replyId, trackSid });
      })
      .catch((error) => logError("voice", `${options.roomName}: reply ${replyId} not bound to its track: ${String(error)}`));
    pendingTrackBindings = binding;
    void binding.finally(() => {
      if (pendingTrackBindings === binding) pendingTrackBindings = undefined;
    });
  };

  // Each segment of the agent's voice named as its first frame goes out, so whoever scores the
  // call binds the interruptions below to the audio they heard (`reply-audio.ts`).
  const cuts = createReplyCuts();
  // LiveKit's internal accessor, as in `first-audio.ts`: only the current speech plays.
  const currentSpeech = (): voice.SpeechHandle | undefined => (session as unknown as { _activity?: { currentSpeech?: voice.SpeechHandle } })._activity?.currentSpeech;
  const replyAudio = createReplyAudio<voice.SpeechHandle>({
    currentSpeech: () => currentSpeech()?.id,
    paused: () => cuts.paused(currentSpeech()),
    resumed: () => cuts.resumed(),
    started: ({ replyId, speechId }) => {
      options.reporter?.event("voice_reply_audio_started", { replyId, speechId });
      bindReplyTrack(replyId);
      room.replyAudioStarting?.(replyId);
    },
  });

  /** Replies whose cut is in the call's record. */
  const cutsReported = new Set<string>();
  const reportCut = (replyId: string | null, speech: voice.SpeechHandle | undefined) => {
    if (replyId !== null) {
      if (cutsReported.has(replyId)) return;
      cutsReported.add(replyId);
    }
    options.reporter?.event("voice_reply_interrupted", {
      replyId,
      cause: cuts.causeOf(speech),
      ...(noise ? { noiseGuard: replyAudio.levelOf(replyId, speech?.id) ?? { speechDbfs: null, thresholdDbfs: noise.thresholdDbfs() } } : {}),
    });
  };

  session.on(voice.AgentSessionEventTypes.AgentFalseInterruption, ({ resumed }) => {
    options.reporter?.event("voice_false_interruption", { resumed, replyId: replyAudio.pausedReply() });
  });

  // A reply finished playing (fully or interrupted): close its debug clip,
  // map it onto the transcript message, and — for barge-ins — rewrite curb's
  // history entry to the playback-synchronized (word-timestamp-aligned)
  // prefix the user actually heard.
  session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (event) => {
    const item = event.item;
    if (item.type === "agent_handoff") {
      // The previous agent's activity has closed: what the swap replaced can close too.
      providerSwitch.handedOver(item.newAgentId);
      return;
    }
    if ("metrics" in item) {
      try {
        reportVoiceLatencies(options.reporter, item.metrics);
      } catch (error) {
        // KEEP-JUSTIFIED: latency telemetry must not terminate a person's call. The
        // malformed measurement is still loud in the runner log and is not stored as a
        // plausible-looking zero.
        logError(
          "voice",
          `could not report conversation latency: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (!("role" in item) || item.role !== "assistant" || !("interrupted" in item)) return;
    clips.finish("assistant"); // one debug clip per spoken reply
    const ordinal = assistantClipsSeen;
    assistantClipsSeen += 1;
    bundle.session.annotateAudio("assistant", {
      room: options.roomName,
      role: "assistant",
      ordinals: [ordinal],
    });
    if (!item.interrupted) {
      bundle.session.replyPlayed();
      return;
    }
    reportCut(replyAudio.interruptedReply(item.id), replyAudio.speechOf(item.id));
    const spoken = ("textContent" in item ? item.textContent : undefined) ?? "";
    // The LENGTH is the diagnosis. If it matches the generated reply, LiveKit
    // did not cut anything — the aligned-transcript path was off, or the TTS
    // returned no word timings — and nothing downstream can recover a cut point
    // that was never computed.
    logInfo(
      "voice",
      `interrupted reply reconciled — heard ${spoken.length} chars: ${JSON.stringify(spoken.slice(0, 80))}`,
    );
    bundle.session.reconcileInterruptedReply(spoken);
  });

  // The reply being spoken right now. `end_call` waits on this handle's
  // playout before disconnecting; LiveKit creates one per reply, and while a
  // reply is playing no other speech can be created (interruption replaces
  // it), so the newest handle is the one carrying the model's closing line.
  let currentReply: PlayingReply | null = null;
  session.on(voice.AgentSessionEventTypes.SpeechCreated, (event) => {
    currentReply = event.speechHandle;
    newestSpeech = event.speechHandle;
    replyAudio.speechCreated(event.speechHandle);
    cuts.speechCreated(event.speechHandle);
    // LiveKit commits an interrupted reply only when it knows a word of it was heard. Kugel TTS
    // times a sentence's words after all of its audio, so a reply cut in its first sentence can
    // have played and leave no item: its cut is reported once the speech is over.
    event.speechHandle.addDoneCallback((speech) => {
      const replyId = replyAudio.interruptedSpeech(speech.id);
      if (replyId !== null) reportCut(replyId, speech);
    });
  });

  failed.sessionStarting();
  await room.startSession({
    session,
    agent,
    /**
     * A typed message on the call's own channel is a caller turn: reported, then answered the
     * SDK's own way (`interrupt`, then `generateReply`), kept deliberately: this hook exists to
     * observe the turn, not to change how it is answered. Except that it first lets the
     * greeting finish: LiveKit refuses to interrupt a reply that disallows interruptions, so
     * the message would be lost.
     */
    onTypedText: async (activeSession, text) => {
      options.reporter?.turn({ speaker: "caller", text, final: true });
      await opening.greeted();
      waitingLine?.hush();
      activeSession.interrupt();
      // A typed turn gets no waiting line.
      if (waitingLine) pendingTyped.push(text);
      activeSession.generateReply({ userInput: text });
    },
  });
  // The room set its output above, and nothing has been said yet.
  if (session.output.audio) {
    const output = replyAudio.output(echo.output(session.output.audio));
    // Outermost: the reply waits for a line that is playing before anything else sees its audio.
    session.output.audio = waitingLine ? waitingLine.output(output) : output;
  }
  room.filterMicrophone?.((frame) => echoGuard.microphone(frame));
  // From here on the caller's voice can stop a reply: the session hears them and its output is
  // wired. The threshold is the session's own, after the project's pipeline had its say.
  const interruption = sessionOptions.turnHandling?.interruption;
  options.reporter?.event("voice_barge_in_ready", {
    mode: interruption?.mode ?? null,
    minSpeechMs: interruption?.minDuration ?? null,
    noiseGuard: noise !== null,
  });
  if (!failed.failed()) openCall(() => opening.sessionStarted());
  logInfo("voice", `voice agent joined call ${options.roomName}`);
  // Follow the conversation's provider settings from here on, and catch up once in case
  // they moved between building the providers and starting the session.
  const followSettings = () => {
    const settings = bundle.runtime.settings;
    void providerSwitch.apply(settings.current());
    return settings.subscribe((next) => void providerSwitch.apply(next));
  };
  let unfollowSettings = followSettings();

  let closing: Promise<void> | null = null;
  const close = (closeOptions: { graceMs?: number } = {}): Promise<void> => {
    closing ??= closeNow(closeOptions.graceMs ?? 0);
    return closing;
  };
  // Leaving the call's room and closing what speaks and listens in it. Once: when the agent
  // leaves a call it put through, or when the call ends.
  let disconnected: Promise<void> | null = null;
  const disconnectRoom = () => (disconnected ??= room.disconnect());
  let released: Promise<PromiseSettledResult<void>[]> | null = null;
  const releaseCall = () =>
    (released ??= Promise.allSettled(
      [
        // First: a ringback still playing stops with the call.
        transferAudio.close(),
        session?.close(),
        disconnectRoom(),
        providerSwitch.close(),
      ].filter((pending): pending is Promise<void> => pending !== undefined),
    ));
  const reportLeftBehind = (results: PromiseSettledResult<void>[]) => {
    // REPORTED, NEVER THROWN. This runs when a call is already over: the room is
    // gone, the participants have left, and there is nothing a caller could do
    // with the failure except log it — which happens here, with the cause.
    //
    // Throwing cost a running dev server. `@livekit/agents` can reject inside
    // its own session close (`Cannot read properties of undefined (reading
    // 'currentSpeech')`), and the callers that hang up fire this as
    // `void call.close()`; an unhandled rejection then takes the whole process
    // down. A bug in someone else's teardown must not end a session that had
    // already finished successfully.
    for (const result of results) {
      if (result.status !== "rejected") continue;
      const failure: unknown = result.reason;
      const detail = failure instanceof Error ? (failure.stack ?? failure.message) : String(failure);
      logError("voice", `closing voice session ${options.roomName} left something behind: ${detail}`);
    }
  };

  // A warm transfer put the caller through: the call is the caller's and the person's now, and
  // the agent leaves its room for good (`WarmTransferHost.leave`). This runs inside the turn
  // whose tool made the transfer, before that tool returns, so the model gets no turn in which
  // it could say another word to them: the conversation is marked left, and the session runs no
  // step after it.
  //
  // Leaving is NOT the call's end, and `onClosed` is not called: the caller and the person are
  // still talking, and a host that heard the session ended could take that for the call being
  // over and cut them off. The session ends when its host ends it (`close`), or, for a host
  // that never does, after LEFT_CALL_CLOSE_AFTER_MS.
  let leaving: Promise<void> | null = null;
  let leftTimer: ReturnType<typeof setTimeout> | null = null;
  const leave = (): Promise<void> => {
    if (closing !== null) return closing;
    leaving ??= leaveNow();
    return leaving;
  };
  const leaveNow = async () => {
    watchdog.cancel();
    silence.stop();
    bundle.runtime.leaveCall();
    // Nothing is heard from the call and nothing is said into it from here, also in the moment
    // before the room is left: no transcript can start a turn, and no reply can play.
    session?.input.setAudioEnabled(false);
    session?.output.setAudioEnabled(false);
    options.reporter?.event("transfer_agent_left", {});
    callTraceOf(bundle.runtime.info)?.transferEnded("left");
    clientMessages.detach();
    unfollowSettings();
    attachTransferAudio(bundle.runtime.info, null);
    // Out of the room before the tool returns. What speaks and listens is closed with it, but
    // not waited for here: the voice session's close waits for the reply this runs in.
    const releasing = releaseCall();
    try {
      await disconnectRoom();
    } catch {
      // KEEP-JUSTIFIED: `releaseCall` holds the same disconnect and reports why it failed.
    }
    void releasing.then(reportLeftBehind);
    logInfo("voice", `voice agent left call ${options.roomName}: the caller was put through; the session stays open until its host ends it`);
    leftTimer = setTimeout(() => {
      logError("voice", `${options.roomName}: nobody ended the session ${LEFT_CALL_CLOSE_AFTER_MS} ms after the agent left the call; ending it`);
      closeFromRoom();
    }, LEFT_CALL_CLOSE_AFTER_MS);
    // A session waiting for its host keeps no process alive that would otherwise exit.
    leftTimer.unref?.();
  };

  const closeNow = async (graceMs: number) => {
    watchdog.cancel();
    silence.stop();
    if (leftTimer !== null) clearTimeout(leftTimer);
    if (leaving !== null) {
      // The agent left this call already: nothing plays that a grace could wait for.
      await leaving;
    } else {
      try {
        const outcome = await waitForCurrentReply(currentReply, graceMs);
        if (outcome !== "idle") logInfo("voice", `closing ${options.roomName}: current reply ${outcome}`);
      } catch (error) {
        // KEEP-JUSTIFIED: the grace is a courtesy to the caller; a reply that fails to play
        // out must not keep the call from ending. The cause is logged.
        const detail = error instanceof Error ? error.message : String(error);
        logError("voice", `closing ${options.roomName}: waiting for the current reply failed: ${detail}`);
      }
      clientMessages.detach();
      unfollowSettings();
    }
    // There is no call to end any more — take end_call back out of context.
    bundle.runtime.setEndCallRequest(null);
    // A consultation under way ends with the call: its person is hung up.
    warmHost.callerLeft();
    attachTransferAudio(bundle.runtime.info, null);
    attachWarmTransferHost(bundle.runtime.info, null);
    cuts.callEnding();
    if (failed.failed() && leaving === null && callerSide(room.participants()).length > 0) {
      // Nothing else is heard or said from here: not a greeting still playing either.
      session?.input.setAudioEnabled(false);
      session?.output.setAudioEnabled(false);
      await tellCallerCallFailed({
        settings: bundle.runtime.settings,
        env,
        given: options.providers?.tts,
        transferAudio,
        roomName: options.roomName,
        reporter: options.reporter,
      });
    }
    const results = await releaseCall();
    if (leaving === null) logInfo("voice", `voice agent left call ${options.roomName}`);
    options.onClosed?.();
    if (leaving === null) reportLeftBehind(results);
  };

  const closeFromRoom = () => {
    void close().catch((error) => {
      const detail = error instanceof Error ? error.message : String(error);
      logError("voice", `failed to close room ${options.roomName}: ${detail}`);
    });
  };

  failed.onEnd(() => {
    if (callerSide(room.participants()).length > 0) closeFromRoom();
  });

  // The model's own hang-up: `end_call` exists in the compiled context only
  // while it is registered, so it appears with this call and leaves with it.
  const hangup = createEndCallHangup({
    currentReply: () => currentReply,
    close: closeFromRoom,
    onCancelled: () => bundle.runtime.endCallCancelled(),
    log: (message) => logInfo("voice", message),
    onError: (error) => {
      const detail = error instanceof Error ? error.message : String(error);
      logError("voice", `end_call could not hang up room ${options.roomName}: ${detail}`);
    },
  });
  // Tear down when the human leaves (the browser tab closed / hung up).
  //
  // On a GRACE, not immediately. "Zero remote participants" means "the human hung up"
  // only when the human was there first, which holds for `curb dev`: the browser opens
  // the room and the agent is dispatched into it. It does not hold on the hosted path,
  // where the agent joins FIRST and the caller arrives after. There, any transient
  // moment with an empty room read as a hangup and tore down a call the caller was
  // still on, right after the first reply.
  //
  // An empty room now starts a timer, and anyone joining cancels it. A caller who
  // really left stays gone and the timer still fires; a caller whose transport blinked
  // keeps their call.
  // The rule itself lives in `caller-watchdog.ts` and is tested there. This block is only
  // the wiring: room events in, one decision out.
  // Runs inside rtc-node's room events, where a throw would escape into its event loop.
  const followHandoff = (step: () => void) => {
    try {
      step();
    } catch (error) {
      // KEEP-JUSTIFIED: the call goes on between caller and target either way; the cause is
      // logged and lands in the call's record.
      const message = error instanceof Error ? error.message : String(error);
      logError("voice", `${options.roomName}: transfer hand-off failed: ${message}`);
      options.reporter?.event("error", { kind: "transfer_handoff", message });
    }
  };
  const watchdog = createCallerWatchdog({
    // A transfer target alone does not keep the call: the caller leaving ends it.
    remoteCount: () => [...room.participants()].filter((p) => !isTransferTarget(p)).length,
    giveUp: closeFromRoom,
    // The session stays up through the grace, so a caller who returns gets a turn. Until then
    // nobody hears the agent: the reply stops at what played, and no check-in fires.
    onCallerGone: () => {
      silence.cancel();
      cuts.callEnding();
      try {
        waitingLine?.hush();
        session?.interrupt({ force: true });
      } catch (error) {
        // KEEP-JUSTIFIED: runs in rtc-node's room events, and the watchdog still ends the call.
        logError("voice", `${options.roomName}: could not stop the reply: ${String(error)}`);
      }
    },
    log: (message) => logInfo("voice", `${options.roomName}: ${message}`),
    emptyRoomMs: EMPTY_ROOM_GRACE_MS,
    noCallerMs: NO_CALLER_GRACE_MS,
  });

  bundle.runtime.setEndCallRequest(hangup.request);
  attachTransferAudio(bundle.runtime.info, transferAudio);
  attachWarmTransferHost(bundle.runtime.info, warmHost);

  room.onParticipantDisconnected((participant) => {
    logInfo(
      "voice",
      `participant left ${options.roomName}: ${participant?.identity ?? "unknown"} ` +
        `(remaining=${[...room.participants()].length})`,
    );
    watchdog.onParticipantLeft();
    if (participant) followHandoff(() => handoff.onParticipantLeft(participant));
    if (callerSide(room.participants()).length === 0) followHandoff(() => warmHost.callerLeft());
  });
  room.onParticipantConnected((participant) => {
    logInfo("voice", `participant joined ${options.roomName}: ${participant?.identity ?? "unknown"}`);
    watchdog.onParticipantJoined();
    if (closing === null && callerSide(room.participants()).length > 0) cuts.callerReturned();
    if (participant) followHandoff(() => handoff.onParticipantJoined(participant));
  });

  // Armed at the point the agent is in the room and waiting, which is the only moment the
  // never-arrived case becomes distinguishable: from here, either somebody joins or nobody
  // ever does.
  watchdog.armForArrival();

  room.onDisconnected((reason) => {
    // The agent left this call itself, after a warm transfer put the caller through: the call
    // goes on without it, and its session is the host's to end.
    if (leaving !== null) return;
    // The AGENT lost the room. No grace: there is nothing left to keep alive.
    logInfo("voice", `agent disconnected from ${options.roomName}: reason=${reason}`);
    // At once: the audio is gone, so what was playing is over before the close gets to it.
    cuts.callEnding();
    closeFromRoom();
  });

  return {
    close,
    clips,
    sendText: async (text: string) => {
      const trimmed = text.trim();
      // A call the agent left has nobody to answer for it.
      if (!trimmed || leaving !== null) return;
      silence.cancel();
      const activeSession = session;
      if (!activeSession) return;
      // The greeting cannot be interrupted, and LiveKit throws rather than queue when
      // asked to: a message typed during it is answered once it has played.
      await opening.greeted();
      // A typed turn is semantically the same barge-in as speech. Wait until
      // LiveKit commits the interrupted, playback-aligned assistant item so
      // curb reconciles the heard prefix before the next turn reads history. The reply may be
      // waiting behind a line, which therefore stops first.
      waitingLine?.hush();
      await activeSession.interrupt().await;
      pendingTyped.push(trimmed);
      activeSession.generateReply({ userInput: trimmed, inputModality: "text" });
    },
    setBundle: (next: AgentSessionBundle) => {
      // The call survives a rewind, so the hang-up has to move with it onto
      // the rebuilt runtime — otherwise end_call would quietly vanish.
      bundle.runtime.setEndCallRequest(null);
      attachTransferAudio(bundle.runtime.info, null);
      attachWarmTransferHost(bundle.runtime.info, null);
      // A transfer under way goes on in the rebuilt runtime, with its onEnded.
      moveTrackedTransfer(bundle.runtime.info, next.runtime.info);
      bundle = next;
      clientMessages.bind(bundle.runtime);
      unfollowSettings();
      unfollowSettings = followSettings();
      bundle.runtime.setEndCallRequest(hangup.request);
      attachTransferAudio(bundle.runtime.info, transferAudio);
      attachWarmTransferHost(bundle.runtime.info, warmHost);
    },
    interrupt: () => {
      silence.cancel();
      waitingLine?.hush();
      session?.interrupt({ force: true });
    },
  };
}
