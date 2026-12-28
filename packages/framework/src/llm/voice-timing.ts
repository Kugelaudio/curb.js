import { AsyncLocalStorage } from "node:async_hooks";
import { logInfo } from "../server/log.js";
import { hasCompleteSentence } from "./turn-speech.js";

export function voiceTimingEnabled(): boolean {
  return process.env.CURB_VOICE_TIMING === "1";
}

type ModelTiming = {
  utteranceId: string;
  attempt: number;
  firstText?: number;
  text: string;
  sentenceLogged: boolean;
};

export const currentVoiceModelTiming = new AsyncLocalStorage<ModelTiming>();

export function voiceModelTiming(utteranceId: string): ModelTiming {
  return { utteranceId, attempt: 0, text: "", sentenceLogged: false };
}

export function markVoiceModelRequest(): void {
  const turn = currentVoiceModelTiming.getStore();
  if (!turn) return;
  turn.attempt += 1;
  turn.firstText = undefined;
  turn.text = "";
  turn.sentenceLogged = false;
  logInfo("voice-timing", JSON.stringify({
    utteranceId: turn.utteranceId,
    attempt: turn.attempt,
    requestSentMs: performance.now(),
  }));
}

export function markVoiceModelText(text: string, finished = false): void {
  const turn = currentVoiceModelTiming.getStore();
  if (!turn?.attempt || turn.sentenceLogged) return;
  const now = performance.now();
  if (turn.firstText === undefined && text.trim()) {
    turn.firstText = now;
    logInfo("voice-timing", JSON.stringify({
      utteranceId: turn.utteranceId,
      attempt: turn.attempt,
      firstVisibleTextMs: now,
    }));
  }
  turn.text = (turn.text + text).slice(-4096);
  if (!hasCompleteSentence(turn.text, finished)) return;
  turn.sentenceLogged = true;
  turn.text = "";
  logInfo("voice-timing", JSON.stringify({
    utteranceId: turn.utteranceId,
    attempt: turn.attempt,
    firstCompleteSentenceMs: now,
  }));
}
