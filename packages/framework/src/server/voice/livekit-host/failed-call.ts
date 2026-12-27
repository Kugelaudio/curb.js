/**
 * A cascaded call that cannot go on: speech recognition is refused from the start, or LiveKit
 * ended the session with an error. The caller hears the line a speech-to-speech call ends on
 * (`../s2s/unavailable-line.ts`), and the call ends. Without this the agent stays in the room,
 * silent.
 *
 * LiveKit runs a failed recognition stream again and ends the session only after the fourth
 * stream in a row. Before the caller's first transcript that is too long: about 17 s for a fast
 * 429, and longer when every refusal itself takes seconds. So at the start of a call it is enough
 * that one stream used up its tries, or that the service still refuses the connect after
 * {@link SPEECH_CONNECT_MS} (`kugel-stt-plugin.ts` reports every refusal). Nothing says that a
 * later try connected, so a refusal (an HTTP status) counts, and a dropped socket alone does not.
 */

import { APIError, APIStatusError, type tts, type voice } from "@livekit/agents";
import type { CallReporter } from "../../../hosted/call-reporter.js";
import { fallbackReplies } from "../../../llm/localized.js";
import { SPEECH_KEYS } from "../../../provider-keys.js";
import type { SessionSettings } from "../../../session-settings.js";
import { logError } from "../../log.js";
import { fallbackVoices, sayUnavailableLine } from "../s2s/unavailable-line.js";
import type { CallTransferAudio } from "./transfer-audio.js";

/** How long after the session starts a refused connect is still waited out. */
export const SPEECH_CONNECT_MS = 4_000;

export function speechRefused(
  event: { type: string; recoverable?: boolean; error?: unknown },
  sinceStartMs: number,
): boolean {
  if (event.type !== "stt_error") return false;
  const { error, recoverable } = event;
  // A retryable error reported as final: the stream's last try.
  if (!recoverable && error instanceof APIError && error.retryable) return true;
  return error instanceof APIStatusError && sinceStartMs >= SPEECH_CONNECT_MS;
}

/**
 * Watch a session for the failures that end its call. Register before the session starts; the
 * call is ended through `onEnd`, at once when it failed before that was set.
 */
export function watchFailedCall(options: {
  session: voice.AgentSession;
  events: typeof voice.AgentSessionEventTypes;
  roomName: string;
  reporter?: CallReporter;
}) {
  const { session, events } = options;
  let failed = false;
  let transcribed = false;
  let startedAt = performance.now();
  let end = () => {};
  const fail = (error: object) => {
    if (failed) return;
    failed = true;
    const cause: unknown = "error" in error ? error.error : error;
    const message = cause instanceof Error ? cause.message : String(cause);
    logError("voice", `${options.roomName}: the call cannot go on: ${message}`);
    options.reporter?.event("error", { kind: "voice_session", message });
    end();
  };
  session.on(events.Error, ({ error }) => {
    if (!transcribed && speechRefused(error as Parameters<typeof speechRefused>[0], performance.now() - startedAt)) {
      fail(error as object);
    }
  });
  session.on(events.Close, ({ error }) => {
    if (error) fail(error);
  });
  return {
    failed: () => failed,
    sessionStarting: () => void (startedAt = performance.now()),
    callerTranscribed: () => void (transcribed = true),
    onEnd: (ending: () => void) => {
      end = ending;
      if (failed) end();
    },
    end: () => end(),
  };
}

/** The last words of a failed call, on the agent's transfer track: the session may be closed. */
export async function tellCallerCallFailed(options: {
  settings: SessionSettings;
  env: Record<string, string | undefined>;
  given?: tts.TTS;
  transferAudio: CallTransferAudio;
  roomName: string;
  reporter?: CallReporter;
}): Promise<void> {
  const { settings, env, given, transferAudio } = options;
  const { stt, tts: descriptor } = settings.current();
  const language = settings.language();
  const line = fallbackReplies(language).refused;
  const voices = fallbackVoices({ refusedKey: SPEECH_KEYS[stt.provider]?.key.read(env), descriptor, language, env, ...(given ? { given } : {}) });
  const publish = async () => ({ ...(await transferAudio.takeOver()), close: async () => {} });
  const log = (message: string) => logError("voice", `${options.roomName}: ${message}`);
  if (await sayUnavailableLine({ line, voices, publish, log })) {
    options.reporter?.turn({ speaker: "agent", text: line, final: true });
  }
}
