// The first model request of a spoken turn, sent while the turn may still go on
// (`turnTaking.earlyRequest`). Nothing it brings is said or recorded here: the turn takes the
// answer only when its own request turns out to be the same, and drops it otherwise.
import type { AgentLlmStreamStep } from "../agent-session.js";
import { closeAbandonedStream, LlmTimeoutError, untilAborted } from "./deadline.js";
import type { AgentChatMessage, AgentRunRequest, AgentRunResponse, AgentStreamPart, AgentToolCall } from "./types.js";

/** What became of an early request: `used` by its turn, or `dropped`. */
export type EarlyOutcome = "used" | "dropped";

/** A text's words alone: speech-to-text often changes only case or punctuation between what it
 * has heard so far and the final text. A mark inside a word or number (`3.5`) stays. */
export function spokenWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/(?<=^|\s)[\p{P}\p{S}]+|[\p{P}\p{S}]+(?=\s|$)/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** A request as the model tells it apart: without when and on what audio a message was heard,
 * and with the newest words compared as words. */
function requestKey({ signal: _signal, messages, ...rest }: AgentRunRequest): string {
  const said = messages.map((message: AgentChatMessage, index) => {
    const { at: _at, audio: _audio, ...sent } = message as AgentChatMessage & { audio?: unknown };
    return index === messages.length - 1 && sent.role === "user" ? { ...sent, content: spokenWords(sent.content) } : sent;
  });
  return JSON.stringify([rest, said]);
}

const toolKey = (name: string, input: Record<string, unknown>) => JSON.stringify([name, input]);

export class EarlyStep {
  private readonly controller = new AbortController();
  private readonly parts: AgentStreamPart[] = [];
  private readonly toolResults = new Map<string, Promise<unknown>>();
  private response: AgentRunResponse | undefined;
  private failure: { error: unknown } | undefined;
  private taken = false;
  private settled = false;
  private wake: Array<() => void> = [];

  constructor(
    private readonly request: AgentRunRequest,
    streamLlm: AgentLlmStreamStep,
    private readonly options: {
      timeoutMs: number;
      /** Start the step's tool calls before its turn, when every one of them may. */
      runEarly: (toolCalls: AgentToolCall[]) => Array<[AgentToolCall, Promise<unknown>]>;
      onSettle?: (outcome: EarlyOutcome) => void;
    },
  ) {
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
          // Once the turn has taken the step, the turn runs its tools itself.
          if (!this.taken) {
            for (const [call, result] of this.options.runEarly(next.value.toolCalls)) {
              this.toolResults.set(toolKey(call.name, call.input), result);
            }
          }
          return;
        }
        this.parts.push(next.value);
        this.notify();
      }
    } catch (error) {
      this.failure = { error };
    } finally {
      clearTimeout(timer);
      if (stream && !drained) closeAbandonedStream(stream);
      this.notify();
    }
  }

  private notify(): void {
    for (const resume of this.wake.splice(0)) resume();
  }

  /** Whether this is the answer to `request`. A request that already failed answers nothing:
   * the turn sends its own. */
  answers(request: AgentRunRequest): boolean {
    return !this.failure && requestKey(this.request) === requestKey(request);
  }

  /** The step's stream for the turn that takes it: what has arrived, then the rest as it comes.
   * `signal` is the turn's, and cancels the request. */
  async *take(signal: AbortSignal): AsyncGenerator<AgentStreamPart, AgentRunResponse> {
    this.taken = true;
    this.settle("used");
    const onAbort = () => this.controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    let next = 0;
    try {
      while (true) {
        if (next < this.parts.length) yield this.parts[next++]!;
        else if (this.failure) throw this.failure.error;
        else if (this.response) return this.response;
        else await new Promise<void>((resume) => this.wake.push(resume));
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (!this.response) this.controller.abort();
    }
  }

  /** The result of the call, if it was started early; each is handed out once. */
  toolResult<T>(name: string, input: Record<string, unknown>): Promise<T> | undefined {
    const key = toolKey(name, input);
    const result = this.toolResults.get(key);
    this.toolResults.delete(key);
    return result as Promise<T> | undefined;
  }

  drop(): void {
    this.taken = true;
    this.settle("dropped");
    this.controller.abort();
  }

  private settle(outcome: EarlyOutcome): void {
    if (this.settled) return;
    this.settled = true;
    this.options.onSettle?.(outcome);
  }
}
