/**
 * A line whose audio is made before the call speaks it. Two kinds: the agent's fixed opening line
 * (`firstTurn: { say }`), known when the voice session is built, while the reply that speaks it
 * waits for the caller to be in the room; and the answer of an early request
 * (`turnTaking.earlySpeech`), made while the caller's turn is still ending, whose reply may say
 * more than was made ahead.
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
  private said: string;

  constructor(
    text: string,
    readonly turnId: number,
    /** The line failed before a reply took it over: that reply is synthesized as usual. */
    private readonly onFailed: (message: string) => void,
    /** The reply may go on after the line: its context is still open for the rest. */
    readonly mayGoOn = false,
    /** The line is thrown away: so many characters were asked of the service for nobody. */
    readonly onDiscard?: (chars: number) => void,
  ) {
    this.said = text;
  }

  /** The words the line was made from so far. */
  get text(): string {
    return this.said;
  }

  /** More words of the line, for one that may go on. */
  add(delta: string): void {
    this.said += delta;
  }

  handleAudio(b64: string): void {
    this.received.push((receiver) => receiver.handleAudio(b64));
  }

  handleWords(words: TtsWordTimestamp[]): void {
    this.received.push((receiver) => receiver.handleWords(words));
  }

  handleDone(): void {
    // A line that may go on is never closed before a reply has it: this one has lost its context.
    if (this.mayGoOn) return this.onFailed("its context closed before the reply");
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
