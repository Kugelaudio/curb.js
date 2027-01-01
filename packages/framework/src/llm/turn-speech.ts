import { namedTool } from "./follow-through.js";
import { normalizeLlmPunctuation } from "./punctuation.js";

/**
 * Where one sentence ends and the next one has begun: closing punctuation (plus any
 * closing quote or bracket) and whitespace, or a line break, followed by the next
 * sentence's first character.
 */
const SENTENCE_BREAK = /(?:[.!?…]+["'”’»)\]]*\s+|\n\s*)(?=\S)/g;

/** A sentence boundary at the end of emitted text: punctuation + whitespace, or a newline. */
const ENDS_AT_BOUNDARY = /(?:[.!?…]+["'”’»)\]]*\s+|\n\s*)$/;

/** Emitted text ending in sentence-closing punctuation without trailing whitespace yet. */
const ENDS_WITH_PUNCT = /[.!?…]+["'”’»)\]]*$/;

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

/** Lowercased label forms that may start at a sentence boundary and require brief lookahead. */
const LABEL_PREFIXES = ["[transactional question]", "transactional question"] as const;

/** A completed label prefix still waiting on its trailing delimiter (`.` / `:` / `\n` vs ordinary words). */
const PENDING_LABEL = /^(?:\[transactional question\][.:]?|transactional question[.:]?)[ \t]*$/i;

/** Tool names that cannot appear as plain prose (underscore, digit, or inner capital), matching `namedTool`. */
const CHECKABLE_TOOL_NAME = /[_\d]|[a-z][A-Z]/;

/** Trailing identifier word that could be an unfinished checkable tool name. */
const TRAILING_IDENT = /[\p{L}\p{N}_]+$/u;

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

/** Whether `tail` (at a sentence boundary) could still grow into a standalone spoken label. */
function couldBeSpokenLabel(tail: string): boolean {
  const lower = tail.trimStart().toLowerCase();
  if (!lower) return false;
  if (LABEL_PREFIXES.some((label) => label.startsWith(lower))) return true;
  return PENDING_LABEL.test(lower);
}

/**
 * Earliest index in `text` from which a standalone spoken classification label might still be
 * forming, or `text.length` when all of `text` is safe to emit.
 */
function labelSafeCut(text: string, prefix: string): number {
  const combined = `${prefix}${text}`;
  const candidates: number[] = prefix === "" ? [0] : [];
  const boundaryRe = /(?:[.!?…]+["'”’»)\]]*\s+|\n\s*)/g;
  for (const match of combined.matchAll(boundaryRe)) {
    const start = match.index + match[0].length - prefix.length;
    if (start >= 0) candidates.push(start);
  }
  for (const start of candidates) {
    if (couldBeSpokenLabel(text.slice(start))) return start;
  }
  return text.length;
}

/** Opt-in timing records of a model step: event names, counts and durations, never words. */
export type SpeechTrace = (event: string, fields?: Record<string, number | boolean | string | null>) => void;

/** Why a piece of a step was said: streamed directly or flushed at step end. */
type ReleaseReason = "stream" | "step_end";

/**
 * What one turn says aloud, decided while its LLM steps stream.
 *
 * Text deltas stream out immediately so TTS can start speaking on the first tokens instead of
 * waiting for an entire sentence to finish. Only narrow lookahead buffers are held:
 * - opening stage directions (`[pauses]`, `(smiles)`) while the opening bracket is unclosed;
 * - standalone spoken classification labels (`Transactional Question.`) while a boundary prefix matches;
 * - a trailing identifier that is a prefix of a checkable tool name (`add_to_list`, `end_call`).
 *
 * When a tool call starts (`toolInputStart`), the step falls silent immediately and any small
 * held tail is dropped. On non-streaming steps (`wholeStep`), a step that calls a tool still
 * says nothing. A tool's own closing line (`end_call` goodbye) is deduplicated against any
 * matching trailing sentences already spoken ({@link unheard}).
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
  /** The current step's small lookahead buffer that has not been emitted yet. */
  private held = "";
  /** A tool call started: nothing more of this step is said before it ends. */
  private muted = false;
  /** The step is a line the framework says word for word ({@link line}), not the model's. */
  private verbatim = false;
  /** The tools of the current step, whose names are never said. */
  private toolNames: readonly string[] = [];
  /** Subset of `toolNames` that `namedTool` checks (underscore, digit, or inner capital). */
  private checkableTools: readonly string[] = [];
  /** The tool name the current step wrote as words. */
  private leaked: string | undefined;
  private trace: SpeechTrace | undefined;
  /** What of the step the trace has already recorded once. */
  private traced = { firstText: false, toolSign: false };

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
    this.traced = { firstText: false, toolSign: false };
    this.step = "";
    this.held = "";
    this.muted = false;
    this.verbatim = false;
    this.toolNames = toolNames;
    this.checkableTools = toolNames.filter((name) => CHECKABLE_TOOL_NAME.test(name));
    this.leaked = undefined;
  }

  /** One streamed text delta. Streams safe text immediately while holding only narrow filter prefixes. */
  text(delta: string): string {
    this.held += delta;
    if (!this.traced.firstText && delta.trim()) {
      this.traced.firstText = true;
      this.trace?.("llm_first_text");
    }
    if (this.muted || this.leaks()) return "";

    // Before any spoken words of this step: hold only whitespace or an unclosed opening stage direction.
    if (!this.step.trim() && !this.verbatim) {
      if (!this.held.trim()) return "";
      if (OPEN_STAGE_DIRECTION.test(this.held)) return "";
      const stripped = this.held.replace(LEADING_STAGE_DIRECTIONS, "");
      if (stripped !== this.held) {
        this.held = stripped;
        if (!this.held.trim() || OPEN_STAGE_DIRECTION.test(this.held)) return "";
      }
    }

    // Strip any completed standalone classification labels at boundaries.
    if (this.spoken && !this.verbatim) {
      this.stripCompletedLabels();
      if (!this.held) return "";
    }

    let safeCut = this.held.length;
    if (this.spoken && !this.verbatim) {
      safeCut = Math.min(safeCut, labelSafeCut(this.held, this.boundaryPrefix()));
    }
    if (this.checkableTools.length > 0 && safeCut > 0) {
      const match = TRAILING_IDENT.exec(this.held.slice(0, safeCut));
      if (match && this.checkableTools.some((name) => name.startsWith(match[0]))) {
        safeCut = Math.min(safeCut, match.index);
      }
    }

    if (safeCut <= 0) return "";
    return this.release(safeCut, "stream");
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

  /** The step's response is complete. `speaks`: it ended without a tool call. Returns any
   * held tail when it speaks; drops it otherwise. */
  endStep(speaks: boolean): string {
    if (speaks && !this.muted && !this.leaks()) {
      if (this.spoken && !this.verbatim) {
        const prefix = this.boundaryPrefix();
        const cleaned = `${prefix}${this.held}`.replace(SPOKEN_LABEL, "$1");
        this.held = prefix ? cleaned.slice(prefix.length) : cleaned;
      }
      return this.release(this.held.length, "step_end");
    }
    if (!speaks) this.toolSign("step_end");
    if (this.held.trim()) {
      this.trace?.("sentence_dropped", { reason: this.leaked ? "tool_name" : "tool_call", heldMs: null });
    }
    this.held = "";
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
   * as text and passes it to `end_call` as well; only whole sentences that were said are left
   * out, compared by their words (case and punctuation aside), so nothing the caller has not
   * heard is dropped. "" when the turn has said all of it.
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

  /** Synthetic prefix capturing whether emitted text ends at a sentence boundary or punctuation. */
  private boundaryPrefix(): string {
    if (!this.step || ENDS_AT_BOUNDARY.test(this.step)) return "";
    if (ENDS_WITH_PUNCT.test(this.step)) return "x.";
    return "x ";
  }

  /** Remove completed spoken labels when we know what follows them (delimiter + non-empty continuation or newline). */
  private stripCompletedLabels(): void {
    // Only replace labels that are finished (not still waiting on trailing delimiter at end of buffer).
    const prefix = this.boundaryPrefix();
    const combined = `${prefix}${this.held}`;
    const cleaned = combined.replace(
      /(^|[.!?…]["'”’»)\]]*\s+|\n\s*)(?:(?:\[Transactional Question\][.:]?[ \t]*(?=\S|\n)|Transactional Question(?:[ \t]*\n|[.:][ \t]*(?=\S|\n))))+/giu,
      "$1",
    );
    this.held = prefix ? cleaned.slice(prefix.length) : cleaned;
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

  private release(cut: number, reason: ReleaseReason): string {
    const piece = this.held.slice(0, cut);
    this.held = this.held.slice(cut);
    if (!piece) return "";
    const out = this.say(piece);
    if (out) {
      if (reason === "step_end" || ENDS_AT_BOUNDARY.test(this.step)) {
        this.trace?.("sentence_released", { reason, heldMs: 0 });
      }
    }
    return out;
  }

  /** Append `piece` to what was said; returns the delta to stream ("" for nothing). */
  private say(piece: string): string {
    let delta = normalizeLlmPunctuation(piece);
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
