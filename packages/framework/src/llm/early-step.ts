// The first model request of a spoken turn, sent while the turn may still go on
// (`turnTaking.earlyRequest`). Nothing it brings is said or recorded here: the turn takes the
// answer only when its own request turns out to be the same, and drops it otherwise.
import type { AgentLlmStreamStep } from "../agent-session.js";
import { closeAbandonedStream, LlmTimeoutError, untilAborted } from "./deadline.js";
import { TurnSpeech } from "./turn-speech.js";
import { type AgentChatMessage, type AgentRunRequest, type AgentRunResponse, type AgentStreamPart, isToolInputStart } from "./types.js";

/** Speech made for an early answer before a turn takes it (`turnTaking.earlySpeech`), in the
 * words the turn will say. None of it is played before `claim`. */
export type EarlySpeech = {
  say(delta: string): void;
  /** The answer is complete: no words follow. */
  end(): void;
  /** A turn took the answer: its reply may play what was made. */
  claim(): void;
  /** The answer is not the reply. Does nothing once a reply has started to play it. */
  discard(): void;
};

/** Why an early request was thrown away. `case-or-punctuation`: nothing else differs from the
 * turn's request. `context`: something other than the newest words differs. */
export type EarlyDropReason = "case-or-punctuation" | "words" | "context" | "failed" | "caller-went-on" | "replaced" | "not-taken";

/** What became of an early request, for logs: how far ahead of its turn a used one was sent,
 * and the size of a dropped one (a provider reports no usage for a cancelled request). */
export type EarlyOutcome =
  | { used: true; aheadMs: number; words: number }
  | { used: false; reason: EarlyDropReason; words: number; requestChars: number };

/** A text's words alone, to tell a change of case or punctuation from one of words. A mark
 * inside a word or number (`3.5`) stays. */
export function spokenWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/(?<=^|\s)[\p{P}\p{S}]+|[\p{P}\p{S}]+(?=\s|$)/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Everything a request sends the model, apart from the newest words; without when and on what
 * audio a message was heard. */
function contextKey({ signal: _signal, messages, ...rest }: AgentRunRequest): string {
  const sent = messages.map((message: AgentChatMessage, index) => {
    const { at: _at, audio: _audio, ...said } = message as AgentChatMessage & { audio?: unknown };
    return index === messages.length - 1 && said.role === "user" ? { ...said, content: "" } : said;
  });
  return JSON.stringify([rest, sent]);
}

const newestWords = ({ messages }: AgentRunRequest) => messages.at(-1)?.content ?? "";

export class EarlyStep {
  private readonly controller = new AbortController();
  private readonly parts: AgentStreamPart[] = [];
  private response: AgentRunResponse | undefined;
  private failure: { error: unknown } | undefined;
  private settled = false;
  private wake: Array<() => void> = [];
  private readonly sentAt = performance.now();
  /** Words the answer so far lets the turn say, for the speech made ahead. */
  private readonly speech = new TurnSpeech(true);
  /** The speech still being fed: until a turn takes the answer, or it is discarded. */
  private feeding: EarlySpeech | undefined;

  constructor(
    private readonly request: AgentRunRequest,
    streamLlm: AgentLlmStreamStep,
    private readonly options: { timeoutMs: number; onSettle?: (outcome: EarlyOutcome) => void; speech?: EarlySpeech },
  ) {
    this.feeding = options.speech;
    this.speech.startStep(request.tools.map((tool) => tool.name));
    void this.read(streamLlm);
  }

  private async read(streamLlm: AgentLlmStreamStep): Promise<void> {
    const { signal } = this.controller;
    const timer = setTimeout(() => this.controller.abort(new LlmTimeoutError(this.options.timeoutMs)), this.options.timeoutMs);
    let stream: ReturnType<AgentLlmStreamStep> | undefined;
    let drained = false;
    try {
      stream = streamLlm({ ...this.request, signal });
      while (true) {
        const next = await untilAborted(stream.next(), signal);
        if (next.done) {
          drained = true;
          this.response = next.value;
          this.finishSpeech(next.value);
          return;
        }
        this.parts.push(next.value);
        this.notify();
        this.speak(next.value);
      }
    } catch (error) {
      this.failure = { error };
      if (this.feeding) this.discardSpeech();
    } finally {
      clearTimeout(timer);
      if (stream && !drained) closeAbandonedStream(stream);
      this.notify();
    }
  }

  private speak(part: AgentStreamPart): void {
    if (!this.feeding) return;
    // A step that calls a tool may say something else by the time it ran: make no more speech.
    if (isToolInputStart(part)) return this.discardSpeech();
    const said = this.speech.text(part.delta);
    if (said) this.feeding.say(said);
  }

  private finishSpeech(response: AgentRunResponse): void {
    if (!this.feeding) return;
    if (response.toolCalls.length > 0) return this.discardSpeech();
    const rest = this.speech.endStep(true);
    if (rest) this.feeding.say(rest);
    this.feeding.end();
  }

  /** Throw away the speech made ahead, unless a reply already plays it. */
  discardSpeech(): void {
    this.feeding = undefined;
    this.options.speech?.discard();
  }

  private notify(): void {
    for (const resume of this.wake.splice(0)) resume();
  }

  /** Why this is not the answer to `request`, or null when it is. Only the very same request
   * is: a difference in case or punctuation drops it too. */
  mismatch(request: AgentRunRequest): EarlyDropReason | null {
    if (this.failure) return "failed";
    if (contextKey(this.request) !== contextKey(request)) return "context";
    const [sent, now] = [newestWords(this.request), newestWords(request)];
    if (sent === now) return null;
    return spokenWords(sent) === spokenWords(now) ? "case-or-punctuation" : "words";
  }

  /** The step's stream for the turn that takes it: what has arrived, then the rest as it comes.
   * `signal` is the turn's, and cancels the request. A request that fails before anything
   * arrived gives way to `fresh`, the turn's own, so the turn runs as without it. */
  async *take(signal: AbortSignal, fresh: () => ReturnType<AgentLlmStreamStep>): AsyncGenerator<AgentStreamPart, AgentRunResponse> {
    this.settle({ used: true, aheadMs: Math.round(performance.now() - this.sentAt), words: this.words() });
    // From here the turn says the words itself.
    this.feeding?.claim();
    this.feeding = undefined;
    const onAbort = () => this.controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    let next = 0;
    try {
      while (true) {
        if (next < this.parts.length) yield this.parts[next++]!;
        else if (this.failure) {
          if (next > 0 || signal.aborted) throw this.failure.error;
          return yield* fresh();
        } else if (this.response) return this.response;
        else await new Promise<void>((resume) => this.wake.push(resume));
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (!this.response) this.controller.abort();
    }
  }

  drop(reason: EarlyDropReason): void {
    const requestChars = JSON.stringify({ ...this.request, signal: undefined }).length;
    this.settle({ used: false, reason, words: this.words(), requestChars });
    this.controller.abort();
    this.discardSpeech();
  }

  private words(): number {
    return spokenWords(newestWords(this.request)).split(" ").length;
  }

  private settle(outcome: EarlyOutcome): void {
    if (this.settled) return;
    this.settled = true;
    this.options.onSettle?.(outcome);
  }
}
