import { namedTool } from "./follow-through.js";
import { normalizeLlmPunctuation } from "./punctuation.js";

/**
 * Where one sentence ends and the next one has begun: closing punctuation (plus any
 * closing quote or bracket) and whitespace, or a line break, followed by the next
 * sentence's first character.
 */
const SENTENCE_BREAK = /(?:[.!?…]+["'”’»)\]]*\s+|\n\s*)(?=\S)/g;

/** For the trace: held text that reads as a finished sentence, closing punctuation or a line
 * break with nothing after it yet. */
const LOOKS_FINISHED = /(?:[.!?…]+["'”’»)\]]*\s*|\S[ \t]*\n\s*)$/;
/** A period after a digit may be the middle of a number ("3." then "14"). */
const MAY_GO_ON = /\d\.\s*$/;
/** Text that stops right at its punctuation, and a delta that carries on the same number or
 * word ("3." then "14"): no sentence ended there. */
const ENDS_AT_PERIOD = /[.!?…]["'”’»)\]]*$/;
const CARRIES_ON = /^[\p{L}\p{N}]/u;

/**
 * Stage directions at the start of a step: narration in brackets or parentheses
 * ("[assistant turned their head away]", "(pauses)") that a model writes in place of words or
 * of skip_turn. Never said: TTS would read it out. A group needs a letter, so a reply opening
 * with "(030) 1234 567" is said.
 */
const LEADING_STAGE_DIRECTIONS = /^\s*(?:(?:\[[^[\]]*\p{L}[^[\]]*\]|\([^()]*\p{L}[^()]*\))\s*)+/u;

/** A step that opens with a bracket or parenthesis it has not closed yet. */
const OPEN_STAGE_DIRECTION = /^\s*(?:(?:\[[^[\]]*\]|\([^()]*\))\s*)*(?:\[[^\]]*|\([^)]*)$/;

/**
 * A classification label standing alone where a sentence starts ("Transactional Question.
 * Does Tuesday work?"), which a model can write in front of its reply. The same words inside
 * a sentence are the reply's own.
 */
const SPOKEN_LABEL =
  /(^|[.!?…]["'”’»)\]]*\s+|\n\s*)(?:(?:\[Transactional Question\][.:]?|Transactional Question(?:[.:]|(?=[ \t]*(?:\n|$))))(?:\s+|$))+/giu;

/** Whether the provider has completed a sentence, including at the end of its stream. */
export function hasCompleteSentence(text: string, finished: boolean): boolean {
  return text.search(SENTENCE_BREAK) >= 0 || (finished && /[.!?…]+["'”’»)\]]*\s*$/.test(text));
}

/** The sentences of `text`, each with the break that follows it, so that joined they are `text`. */
function sentencesOf(text: string): string[] {
  const sentences: string[] = [];
  let from = 0;
  for (const match of text.matchAll(SENTENCE_BREAK)) {
    const end = match.index + match[0].length;
    sentences.push(text.slice(from, end));
    from = end;
  }
  return [...sentences, text.slice(from)].filter((sentence) => sentence.trim());
}

/** A sentence as two of them are compared: its words, whatever their case and punctuation. */
function wordsOf(sentence: string): string {
  return sentence.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Opt-in timing records of a model step: event names, counts and durations, never words. */
export type SpeechTrace = (event: string, fields?: Record<string, number | boolean | string | null>) => void;

/** Why a piece of a step was said: the next sentence had started, or the step ended. */
type ReleaseReason = "next_sentence" | "step_end";

/**
 * What one turn says aloud, decided while its LLM steps stream.
 *
 * A step that calls a tool says nothing, whichever tool it is: words in front of a tool
 * ("Let me check that.") are narration of a wait, and the answer comes after the result. The
 * provider reveals the tool call only after the text, so the newest sentence of a step is
 * HELD: it is released once the next sentence starts, or when the step ends without a tool
 * call. When a tool call starts, the step falls silent: whatever is held stays held until the
 * step ends, and is dropped then. What a tool call says comes from its input or its tool, as
 * a {@link line} of its own once the call ran: an `end_call`'s goodbye, a `<Tool confirm>`
 * read-back. A model that wrote its goodbye as text too has said the start of it by then, so
 * only the rest of the goodbye is said ({@link unheard}).
 *
 * A step's opening stage directions ({@link LEADING_STAGE_DIRECTIONS}) are never said: a step
 * opening with a bracket says nothing until it closed. A step that wrote nothing else says
 * nothing at all. Nor is a tool call the model wrote as words: once the step's unsaid text
 * names one of its tools ({@link namedTool}), the step falls silent as if the call had
 * started, and {@link leakedTool} names it.
 *
 * The transcript records exactly {@link stepText}, so what the model remembers saying is
 * what the caller heard. Steps are joined with one space, so the words of two steps never
 * run together ("for you.What's").
 */
export class TurnSpeech {
  /** `spoken`: the reply is read aloud, so a {@link SPOKEN_LABEL} in it is dropped. */
  constructor(private readonly spoken = false) {}

  /** Everything the turn said, in order. */
  private said = "";
  /** What the current step said. */
  private step = "";
  /** The current step's text that has not been said yet. */
  private held = "";
  /** A tool call started: nothing more of this step is said before it ends. */
  private muted = false;
  /** The step is a line the framework says word for word ({@link line}), not the model's. */
  private verbatim = false;
  /** The tools of the current step, whose names are never said. */
  private toolNames: readonly string[] = [];
  /** The tool name the current step wrote as words. */
  private leaked: string | undefined;
  private trace: SpeechTrace | undefined;
  /** When the held text began to read as a finished sentence; null while it does not. */
  private heldAt: number | null = null;
  /** Whether the trace has recorded that sentence as held. */
  private heldTraced = false;
  /** What of the step the trace has already recorded once. */
  private traced = { firstText: false, firstSentence: false, toolSign: false };

  /** What the turn said aloud, trimmed. */
  get reply(): string {
    return this.said.trim();
  }

  /** What the current step said aloud, trimmed. The transcript records exactly this. */
  get stepText(): string {
    return this.step.trim();
  }

  /** The tool the current step wrote as words instead of calling it, if it did. */
  get leakedTool(): string | undefined {
    return this.leaked;
  }

  /** A new LLM step starts, with `toolNames` the tools it may call. */
  startStep(toolNames: readonly string[] = [], trace?: SpeechTrace): void {
    this.trace = trace;
    this.heldAt = null;
    this.heldTraced = false;
    this.traced = { firstText: false, firstSentence: false, toolSign: false };
    this.step = "";
    this.held = "";
    this.muted = false;
    this.verbatim = false;
    this.toolNames = toolNames;
    this.leaked = undefined;
  }

  /** One streamed text delta. Returns what to say now: every complete sentence but the newest. */
  text(delta: string): string {
    if (ENDS_AT_PERIOD.test(this.held) && CARRIES_ON.test(delta)) this.forgetHeld();
    this.held += delta;
    if (!this.traced.firstText && delta.trim()) {
      this.traced.firstText = true;
      this.trace?.("llm_first_text");
    }
    if (this.muted || this.leaks()) return "";
    if (!this.step.trim() && OPEN_STAGE_DIRECTION.test(this.held)) return "";
    let cut = 0;
    for (const match of this.held.matchAll(SENTENCE_BREAK)) cut = match.index + match[0].length;
    if (cut > 0) {
      this.sentenceHeld();
      this.sentenceCompleted();
    }
    const said = cut === 0 ? "" : this.release(cut, "next_sentence");
    this.noteHeld();
    return said;
  }

  /** The provider started a tool call: nothing more of this step is said. */
  toolInputStart(): void {
    this.toolSign("tool_input_start");
    this.mute();
  }

  /** Nothing more of this step is said, and what is held is dropped when it ends. */
  mute(): void {
    this.muted = true;
  }

  /** The step's response is complete. `speaks`: it ended without a tool call. Returns the
   * held rest when it speaks; drops it otherwise. */
  endStep(speaks: boolean): string {
    this.sentenceHeld();
    if (speaks && !this.leaks()) return this.release(this.held.length, "step_end");
    if (!speaks) this.toolSign("step_end");
    if (this.held.trim()) {
      this.trace?.("sentence_dropped", { reason: this.leaked ? "tool_name" : "tool_call", heldMs: this.heldMs() });
    }
    this.held = "";
    this.forgetHeld();
    return "";
  }

  /** A step that arrived whole (non-streaming transport): said only when it speaks. */
  wholeStep(text: string, speaks: boolean): string {
    this.held = text;
    return this.endStep(speaks);
  }

  /** A line the framework says itself, word for word, as a step of its own: a tool call's
   * goodbye or read-back, or a fallback reply. */
  line(text: string): string {
    this.startStep();
    this.verbatim = true;
    return this.wholeStep(text, true);
  }

  /**
   * The part of `line` the caller has not heard: `line` without its leading sentences that
   * are, word for word, the last sentences this turn said. A model often writes its goodbye
   * as text and passes it to `end_call` as well; of that text every sentence but the newest
   * was said before the tool call showed, and saying the whole goodbye after it would say
   * them twice. Only whole sentences that were said are left out, compared by their words
   * (case and punctuation aside), so nothing the caller has not heard is dropped. "" when
   * the turn has said all of it.
   */
  unheard(line: string): string {
    const said = sentencesOf(this.said).map(wordsOf);
    const sentences = sentencesOf(line);
    for (let count = Math.min(said.length, sentences.length); count > 0; count -= 1) {
      const last = said.slice(-count);
      if (last.every((words, index) => words !== "" && words === wordsOf(sentences[index]!))) {
        return sentences.slice(count).join("").trim();
      }
    }
    return line;
  }

  /** Whether the unsaid text names a tool; if so, the step falls silent. */
  private leaks(): boolean {
    this.leaked ??= namedTool(this.held, this.toolNames);
    if (this.leaked) {
      this.toolSign("tool_name_in_text");
      this.muted = true;
    }
    return this.leaked !== undefined;
  }

  private toolSign(source: "tool_input_start" | "tool_name_in_text" | "step_end"): void {
    if (this.traced.toolSign) return;
    this.traced.toolSign = true;
    this.trace?.("llm_tool_sign", { source });
  }

  /** Notes for the trace since when the held text has read as a finished sentence. */
  private noteHeld(): void {
    if (!LOOKS_FINISHED.test(this.held)) return this.forgetHeld();
    this.heldAt ??= performance.now();
    if (!MAY_GO_ON.test(this.held)) this.sentenceHeld();
  }

  private forgetHeld(): void {
    this.heldAt = null;
    this.heldTraced = false;
  }

  /** Records the held sentence, once. A sentence ending in a number is recorded only when
   * what follows, or the step's end, shows that it was one. */
  private sentenceHeld(): void {
    if (this.heldAt === null || this.heldTraced) return;
    this.heldTraced = true;
    this.sentenceCompleted();
    this.trace?.("sentence_held", this.ago());
  }

  private sentenceCompleted(): void {
    if (this.traced.firstSentence) return;
    this.traced.firstSentence = true;
    this.trace?.("llm_first_sentence", this.ago());
  }

  /** How long before its record the held sentence ended; nothing when it just did. */
  private ago(): { agoMs?: number } {
    const agoMs = this.heldMs();
    return agoMs ? { agoMs } : {};
  }

  /** How long the finished sentence now held has waited; null when none is held. */
  private heldMs(): number | null {
    return this.heldAt === null ? null : performance.now() - this.heldAt;
  }

  private release(cut: number, reason: ReleaseReason): string {
    const piece = this.held.slice(0, cut);
    this.held = this.held.slice(cut);
    if (piece.trim()) {
      // A sentence that ended in the same delta the next one began in waited 0 ms.
      const heldMs = this.heldMs() ?? (reason === "step_end" ? null : 0);
      this.trace?.("sentence_released", { reason, heldMs });
    }
    this.forgetHeld();
    return this.say(piece);
  }

  /** Append `piece` to what was said; returns the delta to stream ("" for nothing). */
  private say(piece: string): string {
    let delta = normalizeLlmPunctuation(piece);
    if (this.spoken && !this.verbatim) delta = delta.replace(SPOKEN_LABEL, "$1");
    if (!this.step.trim()) {
      // The step's first words: no stage direction, no leading whitespace, one space after
      // the turn's last word.
      if (!this.verbatim) delta = delta.replace(LEADING_STAGE_DIRECTIONS, "");
      delta = delta.trimStart();
      if (!delta) return "";
      if (this.said && !/\s$/.test(this.said)) delta = ` ${delta}`;
    }
    this.said += delta;
    this.step += delta;
    return delta;
  }
}
