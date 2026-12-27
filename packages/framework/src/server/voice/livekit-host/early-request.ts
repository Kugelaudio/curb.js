// `turnTaking.earlyRequest`: sends the turn's model request while the caller pauses, and cancels
// it when the caller goes on. See `llm/early-step.ts`.
import { stt } from "@livekit/agents";

export type EarlyRequest = {
  /** The voice activity detector heard the caller stop. */
  paused(): void;
  /** It heard the caller speak. */
  speaking(): void;
  /** What LiveKit hears from the speech-to-text. */
  heard(event: stt.SpeechEvent): void;
  /** A turn took the finals heard so far. */
  turnStarted(): void;
  close(): void;
};

/** A pause after one of these is likelier the turn's end than a breath. */
const SENTENCE_END = /[.?!…。？！]$/;

export function createEarlyRequest(options: { send: (text: string) => void; drop: () => void }): EarlyRequest {
  /** The finals no turn has taken yet. */
  let finals: string[] = [];
  /** The words still being heard. */
  let partial = "";
  let pausing = false;
  /** The text of the request that is out. */
  let sent: string | undefined;

  const drop = () => {
    if (sent === undefined) return;
    sent = undefined;
    options.drop();
  };

  const send = () => {
    const text = [...finals, partial].join(" ");
    if (!SENTENCE_END.test(partial) || text === sent) return;
    sent = text;
    options.send(text);
  };

  return {
    paused() {
      pausing = true;
      send();
    },
    speaking() {
      pausing = false;
      drop();
    },
    heard(event) {
      const text = event.alternatives?.[0]?.text?.trim();
      if (!text) return;
      if (event.type === stt.SpeechEventType.FINAL_TRANSCRIPT) {
        finals.push(text);
        partial = "";
        return;
      }
      if (event.type !== stt.SpeechEventType.INTERIM_TRANSCRIPT) return;
      partial = text;
      const heard = [...finals, partial].join(" ");
      if (heard === sent) return;
      drop();
      // The pause often comes before the partial that ends the sentence.
      if (pausing) send();
    },
    turnStarted() {
      finals = [];
      partial = "";
      sent = undefined;
    },
    close: drop,
  };
}
