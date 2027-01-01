import { endCallGoodbye, unexpectedToolFailureMessage, type AgentSiteRuntime } from "./runtime.js";
import { callTraceOf } from "./call-trace.js";
import { openBlockSessions } from "./blocks/session-registry.js";
import { markThrown, timeToolRun, type SkillChange, type SpanAttributes, type ToolRunTracer } from "./tool-run.js";
import {
  isToolInputStart,
  type AgentChatMessage,
  type AgentMessageAudio,
  type AgentRunRequest,
  type AgentRunResponse,
  type AgentStreamPart,
  type AgentToolCall,
  type AgentToolCallRecord,
  type AgentTurnError,
  type AgentTurnStreamEvent,
  type LlmCallRecord,
} from "./llm/types.js";
import {
  CALL_STAYS_OPEN,
  callKey,
  checkAnswer,
  confirmationRequest,
  confirmedCall,
  cutReadBackNote,
  declinedNote,
  failedAfterYesNote,
  guardVerdict,
  heldCallOf,
  heldMark,
  holdCall,
  newestReplyAsks,
  oneQuestionAtATime,
  pendingLine,
  quickVerdict,
  REPEAT_REFUSED,
  repeatRefused,
  unclearDrops,
  unclearNote,
  withConfirmNote,
  type HeldCall,
  type PendingConfirmation,
} from "./llm/confirmation.js";
import {
  dateLine,
  DEFAULT_TIME_ZONE,
  fallbackReplies,
  isTimeZone,
  type AgentLanguage,
} from "./llm/localized.js";
import { toolMessage } from "./llm/tool-messages.js";
import { capTranscript, contextEvent, interruptedReply, withAudio, withToolCallRecord } from "./llm/transcript.js";
import { closeAbandonedStream, llmTimeoutFromEnv, LlmTimeoutError, untilAborted } from "./llm/deadline.js";
import { isProviderRefusal } from "./llm/resilience.js";
import { LlmTrace } from "./llm/trace.js";
import { TurnQueue } from "./llm/turn-queue.js";
import { type SpeechTrace, TurnSpeech } from "./llm/turn-speech.js";
import { callStaysOpenAfter, namedToolNote } from "./llm/follow-through.js";
import {
  END_CALL_TOOL_NAME,
  SKIP_TURN_TOOL_NAME,
  type ToolCallOutcome,
  type ToolDefinition,
  type ToolResult,
} from "./types.js";
import { END_CALL_VOICE_STYLE } from "./voice-style.js";
import { continuesHeardLine, joinHeardLine } from "./heard-line.js";

export { normalizeLlmPunctuation } from "./llm/punctuation.js";

/** The answer to an `end_call` in the greeting of an inbound call, before the caller said a word. */
export const GREETING_STAYS_OPEN =
  "Not run: the call has just opened and the caller has not said anything yet. Finish your greeting and let them answer.";

/** The answer to a call that follows, in one step, a tool whose line the caller is about to hear. */
const WAITS_FOR_ANSWER =
  "Not run: the caller has not answered what the previous tool offered. Call this after they have answered.";

/** The answer to a skip_turn while an answer is owed: a tool ran, and its turn was cut before the
 * caller heard the result, so "okay, I will wait" must not end it. Given once a turn: a caller
 * who asked for quiet still gets it from a second skip_turn. */
function answerStillOwed(calls: readonly AgentToolCallRecord[]): string {
  const names = [...new Set(calls.map((call) => call.name))].join(", ");
  return `Not run yet: the caller has not heard the result of ${names}. Read their last words again. If they asked you for silence, or for a moment because something else needs them, or no longer want the result, call skip_turn again and write nothing at all: no acknowledgement. If they only agreed to wait for it ("okay", "sure", "I'll wait"), they are waiting for you: tell them the result now, without calling the tool again.`;
}

/** The answer to a repeat of a call whose result is still owed. */
const ALREADY_RAN = "Not run: this call already ran and the caller has not heard its result, which is above. Tell them that result.";

/** Whether `heard` goes on past `before`, whatever the spacing. */
function heardPast(heard: string, before: string): boolean {
  const letters = (text: string) => text.replace(/\s+/g, "").length;
  return letters(heard) > letters(before);
}

/** What two sources want said at the end of one turn, in order. */
function joinLines(first: string | undefined, second: string | undefined): string | undefined {
  return first === undefined ? second : second === undefined ? first : `${first} ${second}`;
}

/**
 * Pluggable LLM transport. The preview injects a `fetch("/api/agent")` client;
 * tests inject a mock. The session itself never touches the network or React.
 * `request.signal` aborts when the turn is cancelled or times out.
 */
export type AgentLlmClient = (request: AgentRunRequest) => Promise<AgentRunResponse>;

/** Optional streaming transport — one LLM step at a time, yields token deltas and the
 * start of each tool call (`{ type: "tool-input-start", toolName }`). */
export type AgentLlmStreamStep = (
  request: AgentRunRequest,
) => AsyncGenerator<AgentStreamPart, AgentRunResponse>;

/** The interaction surface a turn arrives on. Selects the system prompt. */
export type AgentSessionOptions = {
  maxSteps?: number;
  /** Cap on transcript messages sent to the LLM per step (the full transcript
   * is kept for the UI). Oldest messages fall off first. Default: 60. */
  maxTranscriptMessages?: number;
  streamLlm?: AgentLlmStreamStep;
  /** Appended after the compiled system prompt on SPOKEN turns only (turns run
   * with `{ spoken: true }`). The host sets this to the framework's
   * spoken-reply rules — the authored `<SystemPrompt>` stays exactly what the
   * author wrote, and typed turns never see the speech rules. */
  spokenStyleSuffix?: string;
  /** Deadline for one LLM request, in ms. A request still open after it is
   * aborted and the turn ends with a `timeout` error and the fixed apology.
   * Default: env `AGENT_LLM_TIMEOUT_MS`, else 60000. */
  llmTimeoutMs?: number;
  /** How many inputs may wait behind a running turn. One more is refused with
   * a `busy` error event instead of being dropped silently. Default: 8. */
  maxQueuedTurns?: number;
  /** IANA time zone of the date line every LLM request carries
   * (`defineAgent({ timeZone })`). Default: "UTC". */
  timeZone?: string;
  /** The line each conversation opens with, said without the model (`firstTurn: { say }`). */
  opening?: (info: Readonly<Record<string, unknown>>) => string;
  /** Which agent and conversation this session is, read when a span starts (`tool-span.ts`):
   * the conversation's id exists only once its first message is recorded. */
  traceAttributes?: () => SpanAttributes;
  /** Runs and times each tool call. The server passes one that also makes the run a span
   * (`tool-span.ts`); without it a tool run is timed and not traced. */
  traceTool?: ToolRunTracer;
};

/** Per-turn options — one session serves typed and spoken turns alike. */
export type AgentTurnOptions = {
  /** The reply will be spoken aloud: apply the session's spokenStyleSuffix.
   * A spoken input arriving mid-turn is a barge-in: it cancels the turn in
   * flight, then runs. */
  spoken?: boolean;
  /** The caller's words may be the newest transcript entry already ({@link AgentSession.recordHeard}). */
  heard?: boolean;
  /** A speech-to-speech model says the reply in its own words, and its line is what the transcript
   * keeps ({@link AgentSession.recordHeard}), so this turn records its tools but not its words. */
  unsaid?: boolean;
  /** Marks framework-generated user input (e.g. the silence follow-up) so
   * UIs can hide it; the LLM still sees it as a plain user message. */
  kind?: "synthetic";
  /** Cancels THIS turn: while queued it never starts, while running its LLM
   * request is aborted and it ends without an apology. Aborting after the
   * turn ended does nothing. Returning the stream generator cancels the same
   * way; the signal is for callers that wrap the generator. */
  signal?: AbortSignal;
  /** The reply plays out on a voice host that reports how each reply ended
   * ({@link AgentSession.replyPlayed}, {@link AgentSession.reconcileInterruptedReply}). A
   * read-back this turn asks (`<Tool confirm>`) then counts as heard only once the host
   * reports it played to its end. Without it, it counts as heard as soon as it is said
   * (typed chat, `curb say`, `curb test`). */
  readBackHeardOnPlayout?: boolean;
  /** Asked by this turn as it starts, after the last one is over: a voice host answers whether
   * any audio of that turn's cut reply could have reached the caller
   * ({@link AgentSession.replyHeard}, {@link AgentSession.replyUnheard}), and undefined when it
   * was not cut. An unheard reply is recorded as such. A turn that is dropped while it waits never
   * asks, so the host does not take it for the last one. */
  cutReply?: () => "heard" | "unheard" | undefined;
  /** Records when each model request of this turn was sent, answered and said, without
   * any words. Off by default. */
  voiceTrace?: SpeechTrace;
};

const DEFAULT_MAX_STEPS = 8;
const DEFAULT_MAX_TRANSCRIPT_MESSAGES = 60;
const DEFAULT_MAX_QUEUED_TURNS = 8;
/** Lines of a call closer than this, with no reply between them, are one thing the caller said. */
const HEARD_LINE_GAP_MS = 2000;

/** `reply`: everything the turn said aloud. */
type TurnOutcome = { reply: string; error?: AgentTurnError };

/** A tool call that ran, as a turn reports it: whether it succeeded, what the model was answered,
 * how long it took, and the skill it opened or left. */
type ExecutedCall = { toolCall: AgentToolCallRecord; ok: boolean; result: ToolResult; durationMs?: number; skill?: SkillChange };

/** `trace` with the turn and the model request its records belong to. */
function stepTrace(trace: SpeechTrace | undefined, turn: number, step: number): SpeechTrace | undefined {
  return trace && ((event, fields) => trace(event, { turn, step, ...fields }));
}

/**
 * Surface-agnostic agent turn loop. Owns the conversation transcript and the
 * running flag, drives the runtime's tools, and notifies subscribers whenever
 * either changes so a UI (chat, voice, …) can re-render.
 *
 * One turn runs at a time. Input arriving meanwhile waits its turn (FIFO,
 * bounded by `maxQueuedTurns`); spoken input cancels the running turn first.
 */
export class AgentSession {
  private readonly runtime: AgentSiteRuntime;
  private llm: AgentLlmClient;
  private streamLlm?: AgentLlmStreamStep;
  /** The instant the date line of each request carries ({@link useClock}). */
  private now: () => Date = () => new Date();
  private readonly maxSteps: number;
  private readonly maxTranscriptMessages: number;
  private readonly spokenStyleSuffix: string | undefined;
  private readonly llmTimeoutMs: number;
  private readonly traceAttributes: () => SpanAttributes;
  private readonly traceTool: ToolRunTracer;
  /** Every block's part in this conversation (`blocks/session.ts`): told what happens, and
   * asked for the tool call a block makes on its own. */
  private blocks: ReturnType<typeof openBlockSessions>;
  /** The active skill as last seen (`skillChange`); no path is the agent level. */
  private skill = { path: "", title: "" };
  private readonly timeZone: string;
  private readonly opening: AgentSessionOptions["opening"];
  private readonly listeners = new Set<() => void>();
  /** Live token-delta listeners — fed the turn's cumulative assistant text
   * regardless of who drives the turn (chat WS or the voice pipeline). */
  private readonly deltaListeners = new Set<(text: string) => void>();
  // Replaced (never mutated in place) on every change so subscribers reading
  // `messages` get a stable reference between notifications.
  private conversation: AgentChatMessage[] = [];
  /** Whose turn it is: one runs at a time, input arriving meanwhile waits. */
  private readonly turns: TurnQueue;
  /** Cancels the turn in flight (spoken input preempts it); null while idle. */
  private activeTurn: AbortController | null = null;
  /** The LLM input of every step. */
  private readonly llmLog = new LlmTrace(() => this.notify());
  // Fallback ids for mock transports that omit provider tool-call ids.
  private toolCallCounter = 0;
  /** The newest words this session said end in a fixed line (a fallback reply) that the
   * transcript does not hold. A voice host reporting THAT speech, or its cut-off, must not
   * attach its audio to or rewrite an earlier reply the model did say. */
  private endedOnFallbackLine = false;
  /** The running turn records no words ({@link AgentTurnOptions.unsaid}). */
  private unsaid = false;
  /** The action waiting for the caller's yes (`<Tool confirm>`); null when none. */
  private pending: PendingConfirmation | null = null;
  /** How many inputs have arrived. A held action is answered only by a later one. */
  private arrivals = 0;
  /** The voice host reported how the pending read-back ended: played, or cut off. */
  private readBackReported = false;
  /** The caller spoke over a read-back before the host reported it: the host's cut report
   * for it is still to come, and it is about a reply the conversation moved past. */
  private lateCutReport = false;
  /** Where the messages of the last turn start, for a reply the caller never heard. */
  private turnFrom: number | null = null;
  /** Tool calls that ran in a turn cut before the caller heard their result. */
  private owed: AgentToolCallRecord[] = [];
  /** The newest reply, for the host's report of what the caller heard of it: the calls whose
   * results it tells, and what it had said before the last of them ran. */
  private telling: { calls: AgentToolCallRecord[]; before: string } | null = null;
  /** The tool calls the running turn ran. */
  private turnRan: AgentToolCallRecord[] = [];
  /** The running turn had a skip_turn refused for an owed answer. */
  private refusedSkip = false;
  /** The running turn's input is the framework's own, such as the check-in after a silence. */
  private syntheticTurn = false;

  constructor(runtime: AgentSiteRuntime, llm: AgentLlmClient, options: AgentSessionOptions = {}) {
    this.runtime = runtime;
    this.blocks = openBlockSessions(runtime);
    this.llm = llm;
    this.streamLlm = options.streamLlm;
    this.maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.maxTranscriptMessages = options.maxTranscriptMessages ?? DEFAULT_MAX_TRANSCRIPT_MESSAGES;
    this.spokenStyleSuffix = options.spokenStyleSuffix;
    this.traceAttributes = options.traceAttributes ?? (() => ({}));
    this.traceTool = options.traceTool ?? timeToolRun;
    this.llmTimeoutMs = options.llmTimeoutMs ?? llmTimeoutFromEnv();
    this.turns = new TurnQueue(options.maxQueuedTurns ?? DEFAULT_MAX_QUEUED_TURNS, () => this.notify());
    this.timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;
    this.opening = options.opening;
    if (!isTimeZone(this.timeZone)) {
      throw new Error(
        `AgentSession timeZone ${JSON.stringify(this.timeZone)} is not an IANA time zone. Use a name such as "Europe/Berlin", or leave it out for UTC.`,
      );
    }
  }

  /** Current transcript. Treat as read-only; the session owns the array. */
  get messages(): AgentChatMessage[] {
    return this.conversation;
  }

  get isRunning(): boolean {
    return this.turns.running;
  }

  /** Serialized LLM inputs captured on every step. Treat as read-only. */
  get llmTrace(): LlmCallRecord[] {
    return this.llmLog.records;
  }

  /**
   * One request to this session's model outside the conversation, such as a warm transfer's
   * reading of a reply at the transfer number: recorded in {@link llmTrace} like every step and
   * held to the same timeout. Rejects when `signal` aborts, the model fails or the time runs out.
   */
  async ask(request: AgentRunRequest, signal?: AbortSignal): Promise<AgentRunResponse> {
    const call = this.llmLog.sent(request);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new LlmTimeoutError(this.llmTimeoutMs)), this.llmTimeoutMs);
    const aborted = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    try {
      return await untilAborted(this.llm({ ...request, signal: aborted }), aborted);
    } catch (error) {
      this.llmLog.failed(call, describeError(error));
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The action waiting for the caller's yes (`<Tool confirm>`), or null. Treat as read-only. */
  get pendingConfirmation(): PendingConfirmation | null {
    return this.pending;
  }

  /** Subscribe to `messages`/`isRunning` changes. Returns an unsubscribe fn. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Subscribe to the in-flight turn's streaming assistant text (cumulative
   * per LLM step). Fires for EVERY streamed turn — typed or spoken — so UIs
   * render generation live no matter which pipeline drives the session. */
  subscribeDeltas(listener: (text: string) => void): () => void {
    this.deltaListeners.add(listener);
    return () => {
      this.deltaListeners.delete(listener);
    };
  }

  /**
   * Start a new conversation: clears the transcript and the LLM trace.
   * No-ops while a turn or UI action is running.
   * Runtime state (loaded skills, tool results) is intentionally kept — it
   * reflects the app, not the conversation.
   */
  reset(): void {
    if (this.turns.running || this.runtime.ui.actionInFlight) return;
    this.conversation = [];
    this.runtime.ui.show(null);
    this.llmLog.clear();
    this.toolCallCounter = 0;
    this.endedOnFallbackLine = false;
    this.pending = null;
    this.lateCutReport = false;
    this.turnFrom = null;
    this.owed = [];
    this.telling = null;
    this.blocks = openBlockSessions(this.runtime);
    this.skill = { path: "", title: "" };
    this.notify();
  }

  /**
   * Replace the transcript wholesale — the rewind path builds a fresh session,
   * replays the environment, and restores the kept conversation prefix here.
   * No-ops while a turn is running (the turn loop owns the transcript then).
   * `pending` is the action the restored conversation still asks about: the one `curb say`
   * saved, or the one a rewound transcript ends on (`heldAtEnd`). It counts as heard, and the
   * caller's next input answers it; without one, nothing is held.
   */
  restoreTranscript(messages: AgentChatMessage[], pending: HeldCall | null = null): void {
    if (this.turns.running) return;
    this.pending = pending ? { ...pending, heldAt: this.arrivals, heardAt: this.arrivals } : null;
    this.lateCutReport = false;
    this.turnFrom = null;
    this.owed = [];
    this.telling = null;
    this.setMessages([...messages]);
  }

  /**
   * Whether the next turn opens an inbound call: neither the agent nor the caller has said
   * anything yet. The model's greeting (`firstTurn: "agent"`) is such a turn, and it never hangs
   * up: a caller who has not said a word is not done. An outbound call (`call.direction`) may
   * reach a voicemail, where the agent leaves its message and hangs up.
   */
  private inboundOpening(): boolean {
    if (this.runtime.info.snapshot()["call.direction"] === "outbound") return false;
    return !this.conversation.some((message) => message.role === "assistant" || (message.role === "user" && !message.kind));
  }

  /** Open the conversation, once, with the agent's fixed line (no model call), after a synthetic note: a transcript starts
   * on the caller's side, and a failing `opening` then throws only once. Every turn opens first. Null if none or begun. */
  open(): string | null {
    if (!this.opening || this.conversation.some((m) => m.role !== "user" || m.kind !== "context_event")) return null;
    this.setMessages([...this.conversation, { role: "user", kind: "synthetic", content: "(The conversation has just started.)", at: Date.now() }]);
    const line = this.opening(this.runtime.info.snapshot());
    this.setMessages([...this.conversation, { role: "assistant", content: line, at: Date.now() }]);
    return line;
  }

  /**
   * Record a state change the model did not cause (e.g. the user opened a skill or
   * called a tool from the preview UI) as a `context_event` user message, so
   * the model learns of it chronologically. No-ops while a turn is running:
   * mid-turn state changes are already visible in the next step's snapshot,
   * and appending here would race the turn loop's local message list.
   */
  /** A line of a call no turn ran for: the speech-to-speech model heard or said it on its own. */
  recordHeard(role: "user" | "assistant", text: string): void {
    const content = text.trim();
    if (!content || this.turns.running) return;
    const at = Date.now();
    const joined = role === "user" ? this.joinedHeardLine(content, at) : null;
    if (joined) {
      this.setMessages(joined);
      return;
    }
    this.setMessages([...this.conversation, { role, content, at }]);
  }

  /** The transcript with `content` added to the caller's newest line, when a pause only cut one
   * sentence in two, or null. A model can send a part twice, or the whole line again as it grows,
   * after any pause (`heard-line.ts`). An answer to a held action stays whole. */
  private joinedHeardLine(content: string, at: number): AgentChatMessage[] | null {
    const newest = this.conversation.at(-1);
    if (newest?.role !== "user" || newest.kind || this.pending) return null;
    if (at - (newest.at ?? 0) >= HEARD_LINE_GAP_MS && !continuesHeardLine(newest.content, content)) return null;
    return [...this.conversation.slice(0, -1), { ...newest, content: joinHeardLine(newest.content, content), at }];
  }

  recordContextEvent(lines: string[]): void {
    const content = lines.join("\n").trim();
    if (!content || this.turns.running) return;
    this.setMessages([...this.conversation, contextEvent(content)]);
  }

  /**
   * Push external session info (caller number, CRM data, …) into the runtime.
   * When the change is visible in the compiled context, the LLM additionally
   * gets a context event so it learns about it mid-conversation instead of
   * only on the next snapshot.
   */
  updateInfo(values: Record<string, unknown>): void {
    const contextDiff = this.runtime.updateInfo(values);
    if (contextDiff.length > 0) {
      this.recordContextEvent(contextDiff);
    }
  }

  /**
   * Run one full agent turn and return what it said (its steps' words joined
   * with a space). Same loop as {@link runTurnStream}, on the non-streaming
   * transport. Returns "" for empty input, a turn that only emitted tool calls,
   * or a cancelled one. A failed, timed-out or stuck turn returns its fixed
   * fallback line in the agent's language; a failure's cause is logged
   * (console.error) and recorded on the step's {@link llmTrace} entry. Throws
   * when the input queue is full.
   *
   * `observe` sees each event of the turn as it happens: the tools it ran and why it failed,
   * the same events {@link runTurnStream} yields, without its deltas.
   */
  async runTurn(
    userText: string,
    options: AgentTurnOptions = {},
    observe?: (event: AgentTurnStreamEvent) => void,
  ): Promise<string> {
    let reply = "";
    for await (const event of this.turn(userText, options, false)) {
      observe?.(event);
      if (event.type === "error" && event.error.kind === "busy") throw new Error(event.error.message);
      if (event.type === "done") reply = event.reply;
    }
    return reply;
  }

  /**
   * Voice path: stream LLM token deltas so TTS can start speaking early.
   *
   * A step that ends in a tool call says nothing, `end_call` included: its
   * goodbye is said once it ran. The provider shows the tool call only after
   * the text, so each step's newest sentence is held back: it is released once
   * the next sentence starts or the step ends without a tool call, and dropped
   * when a tool call starts. TTS still gets a step's first sentence while the
   * LLM writes its second. The transcript records exactly what was released,
   * and steps are joined with a space. See {@link TurnSpeech}.
   *
   * Uses the non-streaming transport when no streamLlm is configured. Every
   * non-empty input ends with a `done` event, preceded by `error` when the
   * input was refused or the turn did not end in a reply (failure, timeout,
   * step limit, an empty reply twice); such a turn also streams a fixed line
   * in the agent's language as a delta, so a voice caller hears it. The
   * transcript does not record that line: the model never said it.
   *
   * Returning the generator (or aborting `options.signal`) cancels this turn
   * and only this one: a queued turn never starts, a running one is aborted,
   * a finished one is unaffected.
   */
  runTurnStream(userText: string, options: AgentTurnOptions = {}): AsyncGenerator<AgentTurnStreamEvent> {
    const cancel = new AbortController();
    const stream = this.turn(userText, options, true, cancel);
    // A generator paused on an await (queued, or waiting on the provider)
    // only sees return() at its next yield; aborting first stops it now.
    const close = stream.return.bind(stream);
    stream.return = (value) => {
      cancel.abort();
      return close(value);
    };
    return stream;
  }

  private async *turn(
    userText: string,
    options: AgentTurnOptions,
    streaming: boolean,
    cancel = new AbortController(),
  ): AsyncGenerator<AgentTurnStreamEvent> {
    const trimmed = userText.trim();
    if (!trimmed) return;
    // Counted on arrival, before any wait: input that was already waiting when an action
    // was held was said before the caller heard its read-back, so it does not answer it.
    const arrival = ++this.arrivals;

    const { signal } = options;
    const onCancel = () => cancel.abort();
    if (signal?.aborted) cancel.abort();
    else signal?.addEventListener("abort", onCancel, { once: true });
    try {
      // No turn runs for a call the agent left: whatever arrives now is not for it to answer.
      if (cancel.signal.aborted || this.runtime.leftCall) {
        yield { type: "done", reply: "" };
        return;
      }
      if (options.spoken && options.kind !== "synthetic") this.activeTurn?.abort();
      const admission = await this.turns.enter(cancel.signal);
      if (admission === "busy") {
        yield {
          type: "error",
          error: {
            kind: "busy",
            message: `${this.turns.maxWaiting} inputs are already waiting for the running turn; this one was not run: ${JSON.stringify(trimmed.slice(0, 80))}`,
          },
        };
        yield { type: "done", reply: "" };
        return;
      }
      if (admission === "cancelled") {
        yield { type: "done", reply: "" };
        return;
      }
      // The agent left the call while this turn waited for the one that put the caller through:
      // it is admitted now and has nothing to answer. Nothing of it reaches the transcript.
      if (this.runtime.leftCall) {
        this.turns.leave();
        yield { type: "done", reply: "" };
        return;
      }

      // The skill the conversation opens in, or one the app routed to since the last turn.
      const routed = this.skillChange();
      if (routed) yield { type: "skill", ...routed };
      // What a block has to report before the turn: a procedure already in the context when
      // the conversation opens starts here.
      yield* this.blocks.events();
      let outcome: TurnOutcome;
      this.activeTurn = cancel;
      try {
        outcome = yield* this.runLoop(trimmed, options, streaming, cancel, arrival);
        // Before the turn is left: leaving tells subscribers it stopped, and a client takes
        // that as the end of the turn (`say` closes its socket then).
        if (outcome.error) yield { type: "error", error: outcome.error };
      } finally {
        this.activeTurn = null;
        this.turns.leave();
      }
      yield { type: "done", reply: outcome.reply };
    } finally {
      signal?.removeEventListener("abort", onCancel);
    }
  }

  /**
   * The turn loop: appends the user message, then up to `maxSteps` times asks
   * the LLM and runs the tools it requests. An empty step (no text, no tool
   * call) is asked again once. Every exit leaves a consistent transcript: a
   * tool call always has its result, words that were already said stay, and a
   * turn that cannot answer ends in a fixed line the transcript does not hold.
   *
   * While an action waits for the caller's yes, the caller's input (`arrival`, counted
   * on arrival) is first checked as the answer to it (see {@link answerPending}), or drops
   * it when it came before the caller heard the read-back to its end. A step that holds an
   * action ends the turn with its read-back, and a step whose end_call ran with its goodbye.
   */
  private async *runLoop(
    text: string,
    options: AgentTurnOptions,
    streaming: boolean,
    controller: AbortController,
    arrival: number,
  ): AsyncGenerator<AgentTurnStreamEvent, TurnOutcome> {
    try {
      this.open();
    } catch (error) {
      // A `say` function with no line: the caller still gets an answer, as on a voice call.
      const message = error instanceof Error ? error.message : String(error);
      yield { type: "error", error: { kind: "failed", message } };
    }
    this.unsaid = options.unsaid === true;
    // Before anything of this turn: `telling` and `turnFrom` are still the last turn's.
    const cutReply = options.cutReply?.();
    if (cutReply === "heard") this.replyHeard();
    else if (cutReply === "unheard") {
      this.oweTold();
      this.markUnplayedReply();
    }
    this.turnRan = [];
    this.refusedSkip = false;
    this.syntheticTurn = options.kind === "synthetic";
    this.blocks.turnStarted();
    this.turnFrom = this.conversation.length;
    const greets = options.kind === "synthetic" && this.inboundOpening();
    const newest = this.conversation.at(-1);
    const heardAlready = options.heard && newest?.role === "user" && newest.content.endsWith(text);
    let messages: AgentChatMessage[] = heardAlready
      ? this.conversation
      : ((options.heard ? this.joinedHeardLine(text, Date.now()) : null) ?? [
          ...this.conversation,
          { role: "user", content: text, at: Date.now(), ...(options.kind ? { kind: options.kind } : {}) },
        ]);
    this.setMessages(messages);

    const speech = new TurnSpeech(options.spoken === true);
    // The current step said words that no transcript entry holds yet.
    let unrecorded = false;
    // What the turn had said when its last tool ran: no word of it tells that result.
    let saidBeforeRun = "";
    // The current step's llmTrace entry, where a failure of the step is recorded.
    let stepCall: number | null = null;
    let settled = false;
    let failure: { error: unknown } | null = null;
    // Why a turn that ran to its end has no reply.
    let unanswered: AgentTurnError | undefined;
    // The turn is over without a model step: a confirmed tool said its own line.
    let closed = false;
    try {
      // Framework input (the silence follow-up) is not the caller's: it neither answers nor drops.
      const pending = this.pending;
      if (pending && options.kind !== "synthetic" && arrival > pending.heldAt) {
        if (pending.heardAt !== undefined && arrival > pending.heardAt) {
          const answered = yield* this.answerPending(text, messages, controller.signal);
          messages = answered.messages;
          if (answered.say !== undefined) {
            controller.signal.throwIfAborted();
            const delta = speech.line(answered.say);
            messages = this.keepSpokenText(messages, speech.stepText);
            if (streaming && delta) yield this.spokenDelta(delta, speech);
            closed = true;
          }
        } else {
          // Said before the read-back played to its end: it was not asked, so nothing answers it.
          this.pending = null;
          this.lateCutReport = !this.readBackReported;
          messages = this.append(messages, contextEvent(cutReadBackNote(pending)));
        }
      }
      let steps = 0;
      let retriedEmpty = false;
      let retriedLeak = false;
      let requests = 0;
      while (!closed) {
        controller.signal.throwIfAborted();
        // The agent left the call (a warm transfer put the caller through): the conversation
        // is over for it. No step follows, whatever the model would say to a tool's result.
        if (this.runtime.leftCall) break;
        if (steps >= this.maxSteps) {
          unanswered = {
            kind: "step_limit",
            message: `The turn used all ${this.maxSteps} LLM steps (maxSteps) with tool calls still pending. Raise defineAgent({ maxSteps }) if this task needs more.`,
          };
          break;
        }
        stepCall = null;
        const built = this.buildRequest(messages, options.spoken === true);
        const signal = controller.signal;
        const request: AgentRunRequest = { ...built, signal };
        stepCall = this.llmLog.sent(request);
        requests += 1;
        const trace = stepTrace(options.voiceTrace, arrival, requests);
        // Only speech is kept from saying tool names: a typed reply may write one.
        speech.startStep(options.spoken === true ? request.tools.map((tool) => tool.name) : [], trace);
        trace?.("llm_request", { toolsOffered: request.tools.length });
        unrecorded = true;
        const timer = setTimeout(() => controller.abort(new LlmTimeoutError(this.llmTimeoutMs)), this.llmTimeoutMs);
        let response: AgentRunResponse | undefined;
        try {
          response =
            streaming && this.streamLlm
              ? yield* this.streamStep(this.streamLlm(request), speech, signal)
              : await untilAborted(this.llm(request), signal);
        } finally {
          clearTimeout(timer);
          trace?.("llm_step_end", { completed: response !== undefined, toolCalls: response?.toolCalls.length ?? null });
        }

        if (!response.text.trim() && response.toolCalls.length === 0 && !speech.stepText) {
          // The model ended the turn saying nothing, which is never an answer: ask again once.
          unrecorded = false;
          if (!retriedEmpty) {
            retriedEmpty = true;
            continue;
          }
          unanswered = {
            kind: "empty_reply",
            message: "The model answered with no text and no tool call, twice in a row.",
          };
          this.llmLog.failed(stepCall, unanswered.message);
          break;
        }
        // A step that calls a tool says nothing of its own (see TurnSpeech).
        const speaks = response.toolCalls.length === 0;
        if (streaming && this.streamLlm) {
          const rest = speech.endStep(speaks);
          if (rest) yield this.spokenDelta(rest, speech);
        } else {
          speech.wholeStep(response.text, speaks);
        }
        unrecorded = false;

        const leaked = speaks ? speech.leakedTool : undefined;
        if (leaked) {
          // The model wrote a tool call as words, which TurnSpeech never says: ask again once,
          // with a note, keeping what the step said before the name showed.
          console.warn(`[curb] the model wrote the tool name ${leaked} as words instead of calling it; it was not said.`);
          messages = this.keepSpokenText(messages, speech.stepText);
          if (!retriedLeak) {
            retriedLeak = true;
            messages = this.append(messages, contextEvent(namedToolNote(leaked)));
            continue;
          }
          if (!speech.reply) {
            unanswered = {
              kind: "empty_reply",
              message: `The model wrote the tool name ${leaked} as words instead of calling it, twice in a row.`,
            };
            this.llmLog.failed(stepCall, unanswered.message);
          }
          break;
        }

        if (speaks && !speech.stepText) {
          // The model wrote only a stage direction ("[assistant turned their head away]"), which
          // TurnSpeech never says. That is no answer: ask again once, as for an empty reply. A
          // second one ends the turn silent, as the skip_turn the model meant: an apology for a
          // failed turn would answer side talk.
          console.warn(`[curb] the model wrote only a stage direction, which is not said: ${JSON.stringify(response.text.trim())}`);
          if (!retriedEmpty) {
            retriedEmpty = true;
            continue;
          }
          break;
        }
        steps += 1;

        const asksCaller = response.toolCalls.some((call) => !call.error && this.runtime.confirms(call.name));
        const ranBefore = this.turnRan.length;
        const outcome = await this.applyLlmResponse(response, speech.stepText, messages, asksCaller, greets);
        if (this.turnRan.length > ranBefore) saidBeforeRun = speech.reply;
        messages = outcome.messages;
        for (const executed of outcome.toolCalls) {
          const { skill, ...tool } = executed;
          yield { type: "tool", ...tool };
          if (skill) yield { type: "skill", ...skill };
        }
        yield* this.blocks.events();
        const closing = joinLines(outcome.say, outcome.held?.readBack ?? outcome.goodbye);
        if (closing !== undefined) {
          // The turn ends with a tool's own `say` line, the held action's question, or the goodbye
          // of the end_call that ran, word for word, as its own step. Said only now: a cancelled turn says neither, and
          // input that arrived before the question is said never answers it. On a voice host the
          // question is heard once it played to its end, and the call hangs up once the goodbye did.
          controller.signal.throwIfAborted();
          if (outcome.held) {
            const heardAt = options.readBackHeardOnPlayout ? {} : { heardAt: this.arrivals };
            this.pending = { ...outcome.held, heldAt: this.arrivals, ...heardAt };
            this.readBackReported = false;
          }
          // A goodbye whose first sentences the step already said (the model wrote it as text
          // too) goes on from there; one that was said to its end adds nothing. A read-back
          // is always asked in full: it is the question the caller answers.
          const line = outcome.held || outcome.say !== undefined ? closing : speech.unheard(closing);
          if (line) {
            const delta = speech.line(line);
            messages = this.keepSpokenText(messages, speech.stepText);
            if (streaming && delta) yield this.spokenDelta(delta, speech);
          }
        }
        if (outcome.done) break;
      }
      settled = true;
    } catch (error) {
      // An abort without a timeout is a cancellation, not a failure.
      if (!controller.signal.aborted) failure = { error };
      else if (controller.signal.reason instanceof LlmTimeoutError) failure = { error: controller.signal.reason };
    } finally {
      if (!settled) {
        // Cancelled, failed, or the consumer stopped reading: stop the provider,
        // and keep what was already said in the transcript, where an
        // interrupted-reply reconcile can find it.
        controller.abort();
        if (unrecorded) messages = this.keepSpokenText(messages, speech.stepText);
        // Cancelled, not failed: what ran is owed, until the host reports that the caller
        // heard some of what the turn said about it.
        if (!failure) {
          this.owed = [...this.owed, ...this.turnRan];
          this.telling = heardPast(speech.reply, saidBeforeRun) ? { calls: this.owed, before: saidBeforeRun } : null;
        }
      }
      // Whatever this turn said so far is in the transcript.
      if (speech.reply) this.endedOnFallbackLine = false;
    }

    if (failure) {
      const kind = failure.error instanceof LlmTimeoutError ? "timeout" : "failed";
      const detail = describeError(failure.error);
      // KEEP-JUSTIFIED: the caller only gets the fixed apology; the cause goes to
      // the developer log, the error event and the step's trace entry.
      console.error(`[curb] turn ${kind}:`, failure.error);
      if (stepCall !== null) this.llmLog.failed(stepCall, detail);
      unanswered = { kind, message: detail };
    }
    if (!unanswered) {
      if (settled) {
        this.telling = speech.reply ? { calls: [...this.owed, ...this.turnRan], before: saidBeforeRun } : null;
        // A check-in that stayed silent too was told the caller may not want the result: it is
        // not asked for again, so the check-ins end.
        if (speech.reply || this.syntheticTurn) this.owed = [];
        this.blocks.turnEnded();
      }
      return { reply: speech.reply };
    }

    // The caller is told the turn failed: that is the answer they get.
    this.owed = [];
    this.telling = null;
    // The blocks hear of every turn without a reply, a failure, an empty reply or the step limit
    // alike, and one may act on it: often enough in a row, `<Handoff>` has a person take over
    // instead of another apology.
    this.blocks.turnEnded(`${unanswered.kind}: ${unanswered.message}`);
    const own = await this.runBlockCall(messages);
    if (own) {
      const { skill, ...tool } = own.executed;
      yield { type: "tool", ...tool };
      if (skill) yield { type: "skill", ...skill };
      // The block's call is the turn's outcome. The model is not answering, so the caller hears
      // the fixed line the block has for that, if it has one, in place of the apology.
      const line = own.unansweredLine;
      if (line === undefined) return { reply: speech.reply, error: unanswered };
      const delta = speech.line(line);
      this.endedOnFallbackLine = true;
      if (streaming && delta) yield { type: "delta", delta, text: line };
      return { reply: speech.reply, error: unanswered };
    }

    // The caller hears a fixed line in the agent's language, right after whatever
    // the turn already said. The transcript does not record it: the model never
    // said it, and the next request must not show it as the model's words.
    // A provider that refused the request (no key, no payment, no permission) refuses the next
    // one too, so the caller is not asked to say it again.
    const fallback = fallbackReplies(this.language());
    const line =
      unanswered.kind === "step_limit"
        ? fallback.stepLimit
        : failure && isProviderRefusal(failure.error)
          ? fallback.refused
          : fallback.turnFailed;
    const delta = speech.line(line);
    this.endedOnFallbackLine = true;
    if (streaming && delta) yield { type: "delta", delta, text: line };
    return { reply: speech.reply, error: unanswered };
  }

  /** One streamed LLM step: what the step may say is released as it arrives (see
   * {@link TurnSpeech}) and yielded as deltas. Returns the provider's final response. */
  private async *streamStep(
    stream: AsyncGenerator<AgentStreamPart, AgentRunResponse>,
    speech: TurnSpeech,
    signal: AbortSignal,
  ): AsyncGenerator<AgentTurnStreamEvent, AgentRunResponse> {
    let drained = false;
    try {
      while (true) {
        // Aborted while the consumer held a delta: close the stream where it
        // paused instead of asking it for more.
        signal.throwIfAborted();
        const next = await untilAborted(stream.next(), signal);
        if (next.done) {
          drained = true;
          return next.value;
        }
        const part = next.value;
        if (isToolInputStart(part)) {
          speech.toolInputStart();
          continue;
        }
        const said = speech.text(part.delta);
        if (said) yield this.spokenDelta(said, speech);
      }
    } finally {
      if (!drained) closeAbandonedStream(stream);
    }
  }

  /** The delta event for words the turn says, also fed to the live delta listeners. */
  private spokenDelta(delta: string, speech: TurnSpeech): AgentTurnStreamEvent {
    const text = speech.stepText;
    for (const listener of this.deltaListeners) listener(text);
    return { type: "delta", delta, text };
  }

  /** Record the words a step said (before it was cut off, or a read-back). */
  private keepSpokenText(messages: AgentChatMessage[], said: string): AgentChatMessage[] {
    if (!said || this.unsaid) return messages;
    return this.append(messages, { role: "assistant", content: said, at: Date.now() });
  }

  /** `messages` with `message` appended, published as the transcript. */
  private append(messages: AgentChatMessage[], message: AgentChatMessage): AgentChatMessage[] {
    const next = [...messages, message];
    this.setMessages(next);
    return next;
  }

  /** The language the agent speaks now (TTS, else STT, else English). Read per use: a
   * skill with its own voice changes it mid-call. */
  private language(): AgentLanguage {
    return this.runtime.settings.language();
  }

  /**
   * The instant the date line of every later request carries, in place of the real clock. A test
   * pins it, so a request does not differ from the same one a minute later (`curb/testing`'s
   * reply store).
   */
  useClock(now: () => Date): void {
    this.now = now;
  }

  /**
   * Wraps the session's LLM transports: every later request goes through what `wrap` returns
   * for them. A test host puts its reply store here; a session without a streaming transport
   * keeps none.
   */
  wrapLlm(wrap: { llm: (llm: AgentLlmClient) => AgentLlmClient; streamLlm: (streamLlm: AgentLlmStreamStep) => AgentLlmStreamStep }): void {
    this.llm = wrap.llm(this.llm);
    if (this.streamLlm) this.streamLlm = wrap.streamLlm(this.streamLlm);
  }

  /** The system prompt the model receives on the next turn as things stand: the agent's
   * `<SystemPrompt>`, and on a spoken turn the spoken-reply rules after it. */
  systemPromptFor(spoken: boolean): string {
    return this.systemPromptOf(this.runtime.snapshot(), spoken);
  }

  private systemPromptOf(
    snapshot: ReturnType<AgentSiteRuntime["snapshot"]>,
    spoken: boolean,
    tools: readonly ToolDefinition[] = snapshot.context.tools,
  ): string {
    const authored = snapshot.context.systemPrompt ?? "";
    const spokenRules = spoken ? this.spokenRulesFor(tools) : "";
    return spokenRules ? `${authored}\n\n${spokenRules}` : authored;
  }

  private buildRequest(messages: AgentChatMessage[], spoken: boolean): AgentRunRequest {
    const snapshot = this.runtime.snapshot();
    const tools = snapshot.context.tools.map((tool) => (this.runtime.confirms(tool.name) ? withConfirmNote(tool) : tool));
    return {
      systemPrompt: this.systemPromptOf(snapshot, spoken, tools),
      skillTitle: snapshot.context.title,
      // Today's date and time lead the current context. Built here, per request, and never
      // rendered into the tree, so it causes no context events; kept out of the system
      // prompt, so the prompt's prefix does not change every minute. An action waiting for
      // the caller's yes follows, so the model never forgets it.
      stateSnapshot: [
        dateLine(this.now(), this.timeZone, this.language()),
        ...(this.pending ? [pendingLine(this.pending)] : []),
        ...snapshot.stateSnapshot,
      ],
      tools,
      messages: capTranscript(messages, this.maxTranscriptMessages),
    };
  }

  /** The spoken-reply rules for THIS turn: the session's suffix, plus the
   * hang-up rules when `end_call` is actually on the tool surface. The tool
   * exists only while a call is attached, and prompting for a tool the model
   * does not have is how you get a call to a tool that does not exist. */
  private spokenRulesFor(tools: readonly ToolDefinition[]): string {
    if (!this.spokenStyleSuffix) return "";
    if (!tools.some((tool) => tool.name === END_CALL_TOOL_NAME)) return this.spokenStyleSuffix;
    return `${this.spokenStyleSuffix}\n${END_CALL_VOICE_STYLE.join("\n")}`;
  }

  /**
   * Apply one LLM step: record the assistant message (the words the step said
   * aloud, `said`, and/or its native tool calls — a text-less tool step keeps
   * its tool calls with empty text so tool_use/tool_result pairing survives),
   * then execute each tool and append its result with the context diff it
   * caused. Returns the updated transcript and whether the turn loop should
   * stop — no tool calls were made, or the model called one of the framework's
   * turn-ending tools (see runtime.ts): skip_turn, which ends the turn
   * immediately with no reply, or end_call, which ends it with its `goodbye`
   * once it ran (refused, it hangs up nothing and the turn goes on). The model's
   * call of a `confirm` tool (`asksCaller`) is held for the caller's yes instead
   * of run, and the turn ends with its read-back; see {@link refusal} for what
   * such a step, and the greeting of an inbound call (`greets`), refuses.
   */
  private async applyLlmResponse(
    response: AgentRunResponse,
    said: string,
    messages: AgentChatMessage[],
    asksCaller: boolean,
    greets: boolean,
  ): Promise<{
    messages: AgentChatMessage[];
    done: boolean;
    /** Tool calls executed this step, with their success — streaming callers
     * yield these; runTurn ignores them. */
    toolCalls: ExecutedCall[];
    /** The action this step held: the turn ends asking the caller about it. */
    held?: HeldCall;
    /** The line a tool of this step said ({@link ToolResult.say}): the turn ends with it. */
    say?: string;
    /** The goodbye of the end_call this step ran: the turn ends saying it. */
    goodbye?: string;
  }> {
    const planned = response.toolCalls.map((toolCall) => {
      const skillPath = this.runtime.toolDefinition(toolCall.name)?.skillPath;
      const record: AgentToolCallRecord = {
        id: toolCall.id ?? this.nextToolCallId(),
        name: toolCall.name,
        input: toolCall.input,
        ...(skillPath ? { skillPath } : {}),
        ...(toolCall.error ? { invalid: toolCall.error } : {}),
      };
      // The model's call of a `confirm` tool never runs here, and its first stored copy says so.
      const asks = !record.invalid && this.runtime.confirms(record.name);
      return { record, published: asks ? { ...record, invalid: heldMark() } : record };
    });
    const toolCalls = planned.map((call) => call.published);
    let next = messages;
    const assistantAt = next.length;
    if ((said && !this.unsaid) || toolCalls.length > 0) {
      next = [
        ...next,
        {
          role: "assistant",
          content: this.unsaid ? "" : said,
          at: Date.now(),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        },
      ];
      this.setMessages(next);
    }

    if (toolCalls.length === 0) return { messages: next, done: true, toolCalls: [] };

    let held: HeldCall | undefined;
    let goodbye: string | undefined;
    let say: string | undefined;
    // A line that waits for the caller's answer holds back the step's later calls.
    let waits = false;
    // A `continueStep` line reports only its own call: beside a call that ran without a line, the
    // model answers for the whole step.
    let reports = false;
    let unreported = false;
    // A call that failed, whatever its place in the step, is the model's to answer: no line is said.
    let broke = false;
    // end_call runs after every other call of its step, and only when all of them went through:
    // a refused or failed call is the model's to correct, or to tell the caller about, before
    // the call ends. Results are recorded in the order the model wrote the calls.
    const order = planned
      .map((_, index) => index)
      .sort((a, b) => Number(planned[a]!.record.name === END_CALL_TOOL_NAME) - Number(planned[b]!.record.name === END_CALL_TOOL_NAME));
    const failed: string[] = [];
    const ran: { toolCall: AgentToolCallRecord; published: AgentToolCallRecord; outcome: ToolCallOutcome; call: ExecutedCall }[] = [];
    for (const index of order) {
      const { record, published } = planned[index]!;
      let toolCall = record;
      // An earlier call of this step may have changed the tool surface, so a
      // tool is known or unknown, and asks the caller or not, only now. The
      // record says how the call ended (refused, held, run); rewind reads it.
      const confirms = this.runtime.confirms(toolCall.name);
      // After any line the step neither hangs up nor ends silent.
      const endsTurn = toolCall.name === END_CALL_TOOL_NAME || toolCall.name === SKIP_TURN_TOOL_NAME;
      const owedRefusal = toolCall.invalid ? undefined : this.owedRefusal(toolCall);
      const refusal = toolCall.invalid
        ? undefined
        : (owedRefusal ??
          this.refusal(toolCall.name, asksCaller, greets, held, waits || (say !== undefined && endsTurn)) ??
          (toolCall.name === END_CALL_TOOL_NAME && failed.length > 0 ? callStaysOpenAfter(failed) : undefined));
      if (refusal) toolCall = { ...toolCall, invalid: refusal };
      let outcome: ToolCallOutcome;
      let durationMs: number | undefined;
      let skill: SkillChange | undefined;
      let asksFirst = false;
      const repeat = !toolCall.invalid && confirms ? unaskedRepeatOf(next, toolCall) : null;
      if (repeat) toolCall = { ...toolCall, invalid: repeatRefused(toolCall.name, repeat.message) };
      if (!toolCall.invalid && confirms) {
        // The model's call of a `confirm` tool never runs it; runLoop asks the caller.
        const hold = await holdCall(this.runtime, toolCall, this.pending);
        toolCall = hold.toolCall;
        outcome = hold.outcome;
        held ??= hold.held;
        asksFirst = hold.held !== undefined;
      } else {
        ({ outcome, durationMs, skill } = await this.executeToolCall(toolCall));
        this.noteRun(toolCall);
      }
      const ok = outcome.result.ok !== false;
      if (!ok && !asksFirst && refusal !== WAITS_FOR_ANSWER && !owedRefusal) broke = true;
      if (!ok && toolCall.name !== END_CALL_TOOL_NAME && !failed.includes(toolCall.name)) failed.push(toolCall.name);
      // Refused (invalid input, CALL_STAYS_OPEN, GREETING_STAYS_OPEN, or a call of its step that
      // failed), an end_call hung up nothing and says nothing.
      if (ok && toolCall.name === END_CALL_TOOL_NAME) goodbye ??= endCallGoodbye(toolCall.input);
      if (ok && !confirms) {
        const line = outcome.result.say?.trim();
        if (line) {
          say = joinLines(say, line);
          if (outcome.result.continueStep) reports = true;
          else waits = true;
        } else if (!endsTurn) {
          unreported = true;
        }
      }
      ran[index] = {
        toolCall,
        published,
        outcome,
        call: { toolCall, ok, result: outcome.result, ...(durationMs === undefined ? {} : { durationMs }), ...(skill ? { skill } : {}) },
      };
    }
    const executed: ExecutedCall[] = [];
    for (const { toolCall, published, outcome, call } of ran) {
      if (toolCall !== published) next = withToolCallRecord(next, assistantAt, toolCall);
      executed.push(call);
      next = this.append(next, toolMessage(toolCall, outcome));
      if (!toolCall.invalid) this.reportToolRun(toolCall.name, outcome);
    }
    const own = await this.runBlockCall(next);
    if (own) {
      next = own.messages;
      executed.push(own.executed);
    }

    if (broke || (reports && unreported)) say = undefined;

    // skip_turn ends the turn, whatever else the model queued, unless it was refused.
    const staysSilent = ran.some(({ toolCall }) => toolCall.name === SKIP_TURN_TOOL_NAME && !toolCall.invalid);

    // Ends the turn loop immediately even if the model queued other tool
    // calls alongside skip_turn/end_call — every queued call still ran above
    // (so tool_use/tool_result pairing holds), the turn just does not continue
    // into another step.
    return {
      messages: next,
      done: staysSilent || goodbye !== undefined || held !== undefined || say !== undefined,
      toolCalls: executed,
      ...(held ? { held } : {}),
      ...(goodbye ? { goodbye } : {}),
      ...(say ? { say } : {}),
    };
  }

  /** Why `toolCall` must not run while an answer is owed, or undefined. */
  private owedRefusal(toolCall: AgentToolCallRecord): string | undefined {
    if (this.owed.length === 0) return undefined;
    if (toolCall.name === SKIP_TURN_TOOL_NAME) {
      if (this.refusedSkip) return undefined;
      this.refusedSkip = true;
      return answerStillOwed(this.owed);
    }
    // Only where the caller asked for nothing new: they may want something checked again.
    if (!this.refusedSkip && !this.syntheticTurn) return undefined;
    const key = callKey(toolCall.name, toolCall.input);
    return this.owed.some((call) => callKey(call.name, call.input) === key) ? ALREADY_RAN : undefined;
  }

  /** Keep a call that ran, whose result the caller is to hear; the framework's own tools have none. */
  private noteRun(toolCall: AgentToolCallRecord): void {
    if (toolCall.invalid || this.runtime.toolDefinition(toolCall.name)?.scope === "runtime") return;
    this.turnRan.push(toolCall);
  }

  /** Whether a tool ran whose result the caller has not heard, because its turn was cut. */
  get answerOwed(): boolean {
    return this.owed.length > 0;
  }

  /** Why a call of `name` must not run now, or undefined. `asksCaller`: the step calls a
   * `confirm` tool, so the call stays open. `greets`: the turn is the greeting of an inbound
   * call, which the caller has not answered yet, so it stays open too. `held`: the step
   * already holds an action. */
  private refusal(name: string, asksCaller: boolean, greets: boolean, held: HeldCall | undefined, waits: boolean): string | undefined {
    if (!this.runtime.toolDefinition(name)) return `Unknown tool "${name}". Call only the tools you currently have.`;
    if (asksCaller && name === END_CALL_TOOL_NAME) return CALL_STAYS_OPEN;
    if (greets && name === END_CALL_TOOL_NAME) return GREETING_STAYS_OPEN;
    if (held && this.runtime.confirms(name)) return oneQuestionAtATime(held);
    // What follows a line that asks waits for the caller to have heard it and answered.
    if (waits) return WAITS_FOR_ANSWER;
    return undefined;
  }

  /**
   * The caller's input while an action waits for their yes: one small check on the agent's
   * own LLM (`llm/confirmation.ts`) decides how `words` answer the read-back, before the
   * model speaks. A yes runs the action, recorded as a call of its own that the words
   * confirmed, and the model speaks from its result. After a plain yes, which asks for
   * nothing else, an action that went through with a `say` line returns it instead, and the
   * turn ends there, unless the step that asked made other calls too. A no drops it; anything else keeps it. The model reads which as a
   * context event.
   */
  private async *answerPending(
    words: string,
    messages: AgentChatMessage[],
    signal: AbortSignal,
  ): AsyncGenerator<AgentTurnStreamEvent, { messages: AgentChatMessage[]; say?: string }> {
    const pending = this.pending!;
    // A plain yes or no needs no model, and a yes that holds or changes a detail is never one.
    let verdict = quickVerdict(words);
    const plainYes = verdict === "yes";
    if (verdict === null) {
      const request = confirmationRequest(pending.readBack, words);
      const call = this.llmLog.sent(request);
      const checked = await checkAnswer(this.llm, request, signal, this.llmTimeoutMs);
      if (checked.failed) {
        // KEEP-JUSTIFIED: an unanswered check neither runs the action nor fails the turn: it
        // counts as unclear (the model asks again); the cause goes to the log and the trace.
        console.error("[curb] the confirmation check failed; the answer counts as unclear:", checked.failed.error);
        this.llmLog.failed(call, describeError(checked.failed.error));
      }
      verdict = guardVerdict(words, checked.verdict);
    }
    signal.throwIfAborted();
    if (verdict !== "yes") {
      const note = verdict === "no" ? declinedNote(pending, words) : unclearNote(pending, words);
      // A no drops the question, and so does the last unclear answer it takes.
      if (verdict === "no" || unclearDrops(pending)) this.pending = null;
      else this.pending = { ...pending, unclear: (pending.unclear ?? 0) + 1 };
      return { messages: this.append(messages, contextEvent(note)) };
    }
    this.pending = null;
    // Other calls of the step that asked may still wait for an answer, which only the model gives.
    const askedAlone = messages.some(
      (message) => message.role === "assistant" && message.toolCalls?.length === 1 && message.toolCalls[0]!.id === pending.toolCallId,
    );
    const toolCall = confirmedCall(this.runtime, pending, words);
    let next = this.append(messages, { role: "assistant", content: "", at: Date.now(), toolCalls: [toolCall] });
    const { outcome, durationMs, skill } = await this.executeToolCall(toolCall);
    this.noteRun(toolCall);
    next = this.append(next, toolMessage(toolCall, outcome));
    if (!toolCall.invalid) this.reportToolRun(toolCall.name, outcome);
    // The model never called this run itself: say plainly that it failed, so no reply claims it.
    if (!toolCall.invalid && outcome.result.ok === false) next = this.append(next, contextEvent(failedAfterYesNote(pending)));
    yield { type: "tool", toolCall, ok: outcome.result.ok !== false, result: outcome.result, ...(durationMs === undefined ? {} : { durationMs }) };
    if (skill) yield { type: "skill", ...skill };
    // The confirmed action may be what a block acts on (the failure that hands the call off),
    // before the model speaks.
    const own = await this.runBlockCall(next);
    if (own) {
      next = own.messages;
      const { skill: ownSkill, ...tool } = own.executed;
      yield { type: "tool", ...tool };
      if (ownSkill) yield { type: "skill", ...ownSkill };
    }
    yield* this.blocks.events();
    // A line is the whole answer only when nothing else waits for one: a yes that says more, a
    // step that did more than ask, a block's call and a failure are the model's.
    const ran = !toolCall.invalid && outcome.result.ok !== false;
    const say = plainYes && askedAlone && ran && !own && !this.runtime.leftCall ? outcome.result.say?.trim() : undefined;
    return { messages: next, ...(say ? { say } : {}) };
  }

  /** Tell the blocks that the tool `name` ran (`blocks/session.ts`). The framework's own tools
   * are not theirs to hear of. */
  private reportToolRun(name: string, outcome: ToolCallOutcome): void {
    if (this.runtime.toolDefinition(name)?.scope === "runtime") return;
    this.blocks.toolRan(name, outcome.result);
  }

  /** Make the tool call a block has due now (`blocks/session.ts`), on the caller's behalf and
   * without asking the model, recorded as a call of its own. `unansweredLine` is what the caller
   * hears after it when the model did not answer the turn. */
  private async runBlockCall(
    messages: AgentChatMessage[],
  ): Promise<{ messages: AgentChatMessage[]; executed: ExecutedCall; unansweredLine?: string } | undefined> {
    const due = this.blocks.callDue();
    if (!due) return undefined;
    const skillPath = this.runtime.toolDefinition(due.name)?.skillPath;
    const toolCall: AgentToolCallRecord = {
      id: this.nextToolCallId(),
      name: due.name,
      input: due.input,
      ...(skillPath ? { skillPath } : {}),
    };
    let next = this.append(messages, { role: "assistant", content: "", at: Date.now(), toolCalls: [toolCall] });
    const { outcome, durationMs, skill } = await this.executeToolCall(toolCall);
    next = this.append(next, toolMessage(toolCall, outcome));
    const unansweredLine = due.unansweredLine?.(outcome.result);
    return {
      messages: next,
      ...(unansweredLine === undefined ? {} : { unansweredLine }),
      executed: {
        toolCall,
        ok: outcome.result.ok !== false,
        result: outcome.result,
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(skill ? { skill } : {}),
      },
    };
  }

  /** Run one recorded tool call. Always yields a result: the call is already
   * in the transcript, and a call without a result would make every later
   * request invalid (tool_use/tool_result pairing). A call the model cannot
   * make (`invalid`) gets a failed result it can correct itself from, and no
   * duration: it never ran. A call that ran is timed, and a span when the session was handed
   * a tracer (`tool-span.ts`). */
  private async executeToolCall(
    toolCall: AgentToolCallRecord,
  ): Promise<{ outcome: ToolCallOutcome; durationMs?: number; skill?: SkillChange }> {
    if (toolCall.invalid) return { outcome: { result: { ok: false, message: toolCall.invalid }, contextDiff: [] } };
    // On a call the span joins the call's trace.
    const timed = await this.traceTool(
      toolCall,
      this.traceAttributes(),
      () => this.runTool(toolCall),
      () => this.runtime.snapshot().context.path,
      callTraceOf(this.runtime.info)?.context(),
    );
    const skill = this.skillChange();
    return { ...timed, ...(skill ? { skill } : {}) };
  }

  /** The active skill, when it is not the one last seen: read at the start of a turn and after
   * every tool run. A tool run is what mostly changes it (`read_skill`, a tool that routes); the
   * app can route between turns too, and the next look says so. On a call the call's trace
   * hears it. */
  private skillChange(): SkillChange | undefined {
    const { path, title } = this.runtime.snapshot().context;
    const before = this.skill;
    if (path === before.path) return undefined;
    this.skill = { path, title };
    const change: SkillChange = path ? { action: "loaded", path, title } : { action: "exited", ...before };
    callTraceOf(this.runtime.info)?.skill(change);
    return change;
  }

  /** The span attributes of this session's spans, for the call that carries it. */
  spanAttributes(): SpanAttributes {
    return this.traceAttributes();
  }

  private async runTool(toolCall: AgentToolCallRecord): Promise<ToolCallOutcome> {
    try {
      return await this.runtime.callTool(toolCall.name, toolCall.input);
    } catch (error) {
      // KEEP-JUSTIFIED: handler errors are already results (runtime.callTool);
      // this is a failure around the handler (e.g. the re-render). The model
      // gets a failed result, the developer the real error.
      console.error(`[curb] tool "${toolCall.name}" failed outside its handler:`, error);
      const result = { ok: false, message: unexpectedToolFailureMessage(toolCall.name) };
      markThrown(result, error);
      return { result, contextDiff: [] };
    }
  }

  private nextToolCallId(): string {
    this.toolCallCounter += 1;
    return `call_${this.toolCallCounter}`;
  }

  private setMessages(next: AgentChatMessage[]) {
    this.conversation = next;
    this.notify();
  }

  /** Attach real call-audio references to the newest matching message that
   * doesn't have any yet (the voice host maps its clip store onto the
   * transcript so the UI can replay exactly what was heard/said). Skips
   * framework-generated user messages and text-less assistant tool steps. */
  annotateAudio(role: "user" | "assistant", audio: AgentMessageAudio): void {
    // That reply ended in a fallback line no message holds; its audio belongs to none.
    if (role === "assistant" && this.endedOnFallbackLine) return;
    const next = withAudio(this.conversation, role, audio);
    if (next) this.setMessages(next);
  }

  /** Voice hosts call this when a reply played to its end, uninterrupted. On a turn run with
   * `readBackHeardOnPlayout`, the read-back of the action waiting for the caller's yes counts
   * as heard only now, so the caller's next words answer it. Any other reply changes nothing. */
  replyPlayed(): void {
    this.settleTold();
    // A reply that played to its end is never the cut one still to come.
    this.lateCutReport = false;
    const pending = this.pending;
    if (!pending || pending.heardAt !== undefined || this.endedOnFallbackLine) return;
    if (!newestReplyAsks(this.conversation, pending)) return;
    this.readBackReported = true;
    this.pending = { ...pending, heardAt: this.arrivals };
  }

  /** Voice hosts call this when a reply was cut after some of it played: `spokenText` is what
   * played, or absent when the host only knows that audio went out. */
  replyHeard(spokenText?: string): void {
    const before = this.telling?.before;
    if (before === undefined) return;
    if (spokenText === undefined ? before === "" : heardPast(spokenText, before)) this.settleTold();
  }

  /** Voice hosts call this when a reply was cut before any of it played: what it answers is
   * still owed to the caller. */
  replyUnheard(): void {
    if (!this.turns.running) this.oweTold();
  }

  private oweTold(): void {
    if (this.telling) this.owed = this.telling.calls;
  }

  /** The caller heard the newest reply: nothing it tells is owed. */
  private settleTold(): void {
    const told = this.telling?.calls;
    if (!told) return;
    this.owed = this.owed.filter((call) => !told.includes(call));
    this.telling = null;
  }

  /** Reconcile the last assistant reply with what was actually SPOKEN. Voice
   * hosts call this when playback was cut off: the generated text went into
   * history in full, but the user only heard a prefix — replace the entry so
   * the model's memory matches the user's ears (LiveKit reports the spoken
   * prefix from playback-synchronized transcripts). It never decides a held
   * action: a read-back that did not play to its end is not heard, and the
   * caller's next words drop it. A report that lands after their next input
   * (a turn is running, or it is the cut read-back they spoke over) is about a
   * reply the conversation moved past, and changes nothing. */
  reconcileInterruptedReply(spokenText: string): void {
    if (this.lateCutReport) {
      this.lateCutReport = false;
      return;
    }
    // Also while the next turn runs: its skip_turn must not be refused for what was heard.
    this.replyHeard(spokenText);
    // The cut-off speech ended in a fallback line the transcript does not hold: the last
    // assistant message is an earlier reply, which played in full.
    if (this.turns.running || this.endedOnFallbackLine) return;
    // Still unsettled, so nothing that tells the result was heard.
    this.replyUnheard();
    for (let i = this.conversation.length - 1; i >= 0; i -= 1) {
      const message = this.conversation[i];
      if (message?.role !== "assistant") continue;
      if (this.pending && heldCallOf(this.conversation, i)?.id === this.pending.toolCallId) {
        this.readBackReported = true;
      }
      const cut = interruptedReply(message, spokenText);
      if (cut) this.setMessages(this.conversation.map((entry, at) => (at === i ? cut : entry)));
      return;
    }
  }

  /** The last reply was cut before a sound of it reached the caller (a pause inside one sentence
   * is enough): the model must not take their next words as the answer to it. */
  private markUnplayedReply(): void {
    const from = this.turnFrom;
    if (from === null) return;
    this.setMessages(
      this.conversation.map((message, at) =>
        at < from || message.role !== "assistant" ? message : (interruptedReply(message, "") ?? message),
      ),
    );
  }

  private notify() {
    // Listeners must not throw — a throwing listener propagates loudly rather
    // than silently leaving other subscribers un-notified.
    for (const listener of this.listeners) {
      listener();
    }
  }
}

/**
 * The earlier run of `toolCall` when the model repeats it without the caller asking: a call the
 * caller's yes made with exactly this tool and input ran and succeeded in `messages`, and since
 * then no refused repeat of it was followed by the caller's own words. Null when the call may be
 * held for the caller's yes: it never ran, or it was refused once and the caller spoke since (the
 * model asked whether they want it again), so a legitimate repeat (book, cancel, book again; one
 * more of the same) costs one question more and an accidental one never runs.
 */
function unaskedRepeatOf(messages: readonly AgentChatMessage[], toolCall: AgentToolCallRecord): { message?: string } | null {
  const key = callKey(toolCall.name, toolCall.input);
  const confirmed = new Set<string>();
  let ran: { message?: string } | null = null;
  let refused = false;
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) {
        if (callKey(call.name, call.input) !== key) continue;
        if (call.confirmedBy !== undefined && !call.invalid) confirmed.add(call.id);
        else if (ran && call.invalid?.startsWith(REPEAT_REFUSED)) refused = true;
      }
    } else if (message.role === "tool" && confirmed.has(message.toolCallId) && message.result.ok !== false) {
      ran = message.result.message === undefined ? {} : { message: message.result.message };
      refused = false;
    } else if (message.role === "user" && message.kind === undefined && refused) {
      // The caller spoke after the model was told it already ran: a repeat now is theirs.
      ran = null;
      refused = false;
    }
  }
  return ran;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
