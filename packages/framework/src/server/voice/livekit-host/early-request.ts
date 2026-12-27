// `turnTaking.earlyRequest`: watches what speech-to-text has heard so far and, once it has stood
// still for a moment (the caller pauses), sends the turn's model request. See `llm/early-step.ts`.
import { stt } from "@livekit/agents";
import { spokenWords } from "../../../llm/early-step.js";

/** How long the heard words must stand still before the request is sent. */
export const EARLY_REQUEST_SETTLE_MS = 200;

export type EarlyRequest = {
  heard(event: stt.SpeechEvent): void;
  /** A turn took the finals heard so far. */
  turnStarted(): void;
  close(): void;
};

export function createEarlyRequest(options: { send: (text: string) => void; drop: () => void }): EarlyRequest {
  /** The finals no turn has taken yet. */
  let finals: string[] = [];
  let heard = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    heard({ type, alternatives }) {
      const final = type === stt.SpeechEventType.FINAL_TRANSCRIPT;
      if (!final && type !== stt.SpeechEventType.INTERIM_TRANSCRIPT) return;
      const text = alternatives?.[0]?.text?.trim();
      if (!text) return;
      const turn = [...finals, text].join(" ");
      if (final) finals.push(text);
      if (spokenWords(turn) === spokenWords(heard)) return;
      heard = turn;
      options.drop();
      clearTimeout(timer);
      timer = setTimeout(() => options.send(turn), EARLY_REQUEST_SETTLE_MS);
    },
    turnStarted() {
      clearTimeout(timer);
      finals = [];
      heard = "";
    },
    close() {
      clearTimeout(timer);
      options.drop();
    },
  };
}
