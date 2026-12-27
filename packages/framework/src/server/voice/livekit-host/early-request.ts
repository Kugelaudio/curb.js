// `turnTaking.earlyRequest`: sends the turn's model request on the speech-to-text's first final
// text, and cancels it when the caller goes on. See `llm/early-step.ts`.
import { stt } from "@livekit/agents";

export type EarlyRequest = {
  /** A turn's first final, its revision still to come (`KugelSTT.onFirstFinal`). */
  firstFinal(text: string): void;
  /** What LiveKit hears from the speech-to-text. */
  heard(event: stt.SpeechEvent): void;
  /** A turn took the finals heard so far. */
  turnStarted(): void;
  close(): void;
};

export function createEarlyRequest(options: { send: (text: string) => void; drop: () => void }): EarlyRequest {
  /** The finals no turn has taken yet. */
  let finals: string[] = [];
  return {
    firstFinal(text) {
      if (text.trim()) options.send([...finals, text.trim()].join(" "));
    },
    heard(event) {
      const text = event.alternatives?.[0]?.text?.trim();
      if (!text) return;
      if (event.type === stt.SpeechEventType.FINAL_TRANSCRIPT) finals.push(text);
      else if (event.type === stt.SpeechEventType.INTERIM_TRANSCRIPT) options.drop();
    },
    turnStarted() {
      finals = [];
    },
    close: options.drop,
  };
}
