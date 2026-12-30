/**
 * A line whose audio is made before the call speaks it: the agent's fixed opening line
 * (`firstTurn: { say }`), which is known when the voice session is built, while the reply that
 * speaks it waits for the caller to be in the room.
 *
 * It keeps what the voice service sends for the line, in order, until a reply takes it over
 * (`KugelSynthesizeStream`), so that reply's audio, word times, captions and records are the
 * ones it would have had.
 */

import type { TtsWordTimestamp } from "../kugel-tts.js";

/** What receives the voice service's frames for one turn. */
export type TurnReceiver = {
  handleAudio(b64: string): void;
  handleWords(words: TtsWordTimestamp[]): void;
  handleDone(): void;
  handleError(message: string): void;
  close(): void;
};

export class PreparedLine implements TurnReceiver {
  private readonly received: Array<(receiver: TurnReceiver) => void> = [];

  constructor(
    readonly text: string,
    readonly turnId: number,
    /** The line failed before a reply took it over: that reply is synthesized as usual. */
    private readonly onFailed: (message: string) => void,
  ) {}

  handleAudio(b64: string): void {
    this.received.push((receiver) => receiver.handleAudio(b64));
  }

  handleWords(words: TtsWordTimestamp[]): void {
    this.received.push((receiver) => receiver.handleWords(words));
  }

  handleDone(): void {
    this.received.push((receiver) => receiver.handleDone());
  }

  handleError(message: string): void {
    this.onFailed(message);
  }

  close(): void {
    this.received.length = 0;
  }

  /** Whether a reply that has said `spoken` so far can still turn out to be this line. */
  mayBecome(spoken: string): boolean {
    return this.text.startsWith(spoken) || this.is(spoken);
  }

  /** Whether `spoken` is this line. Spaces around it are not spoken. */
  is(spoken: string): boolean {
    return spoken.trim() === this.text.trim();
  }

  /** Give `receiver` everything that has arrived. What arrives later goes to it directly. */
  replayTo(receiver: TurnReceiver): void {
    for (const deliver of this.received.splice(0)) deliver(receiver);
  }
}
