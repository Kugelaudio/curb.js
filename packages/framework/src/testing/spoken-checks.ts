import type { ScenarioToolCall, ScenarioTurn } from "./scenario.js";
import { agentWords, sentences } from "./style.js";

/**
 * Built-in checks of what the agent says against what it did, read from the transcript alone:
 * a reply that ends on an action nothing took, a reply that says an action went through when
 * it did not, words a voice would read out that are not words (tags, stage directions), and a
 * reply in another language than the conversation's. No model is asked, so the same
 * conversation always gives the same result. Each errs on the side of passing: a sentence it
 * cannot read for sure is left alone.
 */

/** Tools the framework itself offers: they take no action in the caller's world. */
const FRAMEWORK_TOOLS = new Set(["read_skill", "skip_turn", "end_call"]);

const label = (turn: ScenarioTurn) => (turn.caller === null ? "the greeting" : `turn ${turn.turn}`);
const quoted = (sentence: string) => JSON.stringify(sentence.length > 120 ? `${sentence.slice(0, 117)}...` : sentence);

/** A sentence that asks: the agent offers or asks, it does not announce. */
const asks = (sentence: string) => /[?¿]\s*["'”’»)]*$/.test(sentence.trim());

/** A sentence said in the negative: "is not booked yet", "wurde nicht gebucht". */
const NEGATED = /\b(?:not|n't|never|no longer|nothing|unable|couldn't|could not|didn't|nicht|kein\w*|nichts|nie|noch nicht|leider)\b|n't\b/iu;

/**
 * Announcements of something the agent is about to do in the call, right now: "Let me check
 * that.", "One moment.", "Einen Moment, ich schaue nach." A later promise ("We will send you
 * the documents") is not one: it may well happen after the call.
 */
const PROMISES = [
  /\blet me (?:just |quickly |briefly )?(?:check|look|see|find|search|pull|verify|confirm|book|schedule|cancel|transfer|connect|put you|update|change|send|get|note|enter|create|set|file|open|forward)\b/i,
  /\b(?:one|just a|give me a) (?:moment|second|sec)\b/i,
  /\b(?:i(?:'ll| will| am going to|'m going to)) (?:now |just |quickly |right away |immediately )?(?:check|look (?:that |it |this )?up|look into|book|schedule|cancel|transfer|connect|put you through|send|update|change|enter|file|forward)\b.*\b(?:now|right away|right now|immediately|for you|real quick|quickly)\b/i,
  /\bi(?:'m| am) (?:now |just )?(?:checking|looking|booking|scheduling|cancell?ing|transferring|connecting|sending|updating|pulling)\b/i,
  /\b(?:einen|ein|kleinen|kurzen) (?:moment|augenblick|sekunde)\b/iu,
  /\bmoment(?:,)? bitte\b/iu,
  /\blassen sie mich\b/iu,
  /\bich (?:schaue?|schau|sehe|seh|prüfe|prüf|checke|check|suche|buche|storniere|verbinde|leite|trage|sende|schicke) (?:\p{L}+ ){0,5}?(?:jetzt|gleich|sofort|mal|kurz|nach|direkt)\b/iu,
];

/** The first immediate-action announcement among the agent's last words in `turn`, or null. */
function unkeptPromise(turn: ScenarioTurn): string | null {
  if (turn.endedCall || turn.skipped) return null;
  // A tool that ran in the turn may be what the words announced (a transfer's own line).
  if (turn.toolCalls.some((call) => call.ok && !FRAMEWORK_TOOLS.has(call.name))) return null;
  const last = sentences(agentWords(turn)).at(-1);
  if (!last || asks(last)) return null;
  return PROMISES.some((pattern) => pattern.test(last)) ? last : null;
}

/**
 * Words that say an action went through. English needs a form of "to be" or "to have" in front
 * ("is booked", "I've cancelled it", "you're all set"); German a participle with its helper
 * anywhere in the sentence ("Ich habe den Termin gebucht").
 */
const DONE_PARTICIPLES_EN =
  "booked|scheduled|cancell?ed|sent|confirmed|reserved|updated|changed|saved|created|submitted|registered|ordered|processed|completed|transferred|set up|arranged|entered|rebooked|moved|done|taken care of";
const DONE_EN = new RegExp(
  `\\b(?:(?:is|are|was|were|has been|have been|'s|'re)(?: now| all| already| successfully)? (?:${DONE_PARTICIPLES_EN})|i(?:'ve| have)(?: now| just| already| successfully)? (?:${DONE_PARTICIPLES_EN})|all set)\\b`,
  "i",
);
const DONE_DE_PARTICIPLE =
  /\b(?:gebucht|eingetragen|storniert|abgesagt|bestätigt|erledigt|gesendet|geschickt|verschickt|reserviert|geändert|gespeichert|angelegt|erstellt|vereinbart|verschoben|weitergeleitet|aufgenommen|umgebucht)\b/iu;
const DONE_DE_HELPER = /\b(?:habe|hab|haben|hat|ist|sind|wurde|wurden|steht|stehen)\b/iu;

function claimsDone(sentence: string): boolean {
  if (asks(sentence) || NEGATED.test(sentence)) return false;
  return DONE_EN.test(sentence) || (DONE_DE_PARTICIPLE.test(sentence) && DONE_DE_HELPER.test(sentence));
}

const inputKey = (call: ScenarioToolCall) => `${call.name}\u0000${JSON.stringify(call.input)}`;

/**
 * A sentence of `turn` that says an action went through when the turn shows it did not: the
 * caller's answer did not release the action held for their yes, or a call of a tool was held,
 * refused or failed and nothing of the caller's world ran in the turn. A call refused because
 * the same call already ran earlier is done, so it does not count. The read-back of a held
 * call is the question, not a claim.
 */
function falseSuccess(turn: ScenarioTurn, ranBefore: ReadonlySet<string>): string | null {
  const ran = turn.toolCalls.some((call) => call.ok && !FRAMEWORK_TOOLS.has(call.name));
  const notDone = turn.toolCalls.some(
    (call) => !call.ok && !FRAMEWORK_TOOLS.has(call.name) && !ranBefore.has(inputKey(call)),
  );
  const declined = turn.confirmation !== null && !turn.confirmation.ran;
  if (ran || !(notDone || declined)) return null;
  let words = agentWords(turn);
  for (const call of turn.toolCalls) if (call.heldFor) words = words.replace(call.heldFor, " ");
  return sentences(words).find(claimsDone) ?? null;
}

/**
 * Words a voice reads out that are not meant to be said: a tag (`<break time="1s"/>`,
 * `<laugh>`), a direction in square brackets ("[laughs]"), or a known one in parentheses or
 * asterisks ("(sighs)", "*lacht*"). A markdown link's "[text](url)" is not one.
 */
const MARKUP = [
  /<\/?[a-z][\w:-]*(?:\s[^<>]*)?\/?>/i,
  /\[[^[\]\n]{0,40}\p{L}[^[\]\n]{0,40}\](?!\()/u,
  /[(*](?:laughs?|laughing|chuckles?|giggles?|sighs?|smiles?|pauses?|clears throat|coughs?|lacht|lachen|kichert|seufzt|lächelt|pausiert|räuspert sich|hustet)[)*]/iu,
];

function markupIn(turn: ScenarioTurn): string | null {
  const words = agentWords(turn);
  for (const pattern of MARKUP) {
    const found = words.match(pattern);
    if (found) return found[0];
  }
  return null;
}

/**
 * Small words only one language uses, for telling a sentence's language. A sentence counts as
 * a language when at least {@link MIN_HITS} of its words are that language's and at least twice
 * as many as any other's; otherwise it is left alone. Words two lists share are dropped.
 */
const STOPWORDS: Record<string, string[]> = {
  English: "the and you your is are i i'm it's that this with for of to have would can please what we our be not my me at on it do just there here they them how when which about from yes thank thanks".split(" "),
  German: "der das und ich sie ist nicht ein eine einen einem mit für auf ihr ihre ihnen wir sind haben gerne gern bitte noch auch dann wie den dem zu es kann können mir mich uns schon oder aber sehr wird werden ja nein danke hier gibt welche wann sich vielen".split(" "),
  French: "le la les et vous est je pour avec une des du nous pas que qui oui merci votre ce cette sont avez très bien".split(" "),
  Spanish: "el los las y usted para con una por gracias sí su del muy está tiene puedo quiero hola sus".split(" "),
};
const MIN_HITS = 2;
const SHARED = (() => {
  const seen = new Map<string, number>();
  for (const words of Object.values(STOPWORDS)) for (const word of new Set(words)) seen.set(word, (seen.get(word) ?? 0) + 1);
  return new Set([...seen].filter(([, count]) => count > 1).map(([word]) => word));
})();
const LANGUAGE_OF_WORD = new Map(
  Object.entries(STOPWORDS).flatMap(([language, words]) => words.filter((word) => !SHARED.has(word)).map((word) => [word, language] as const)),
);

/** The language `text` is in, or null when its words do not say so clearly. */
export function languageOf(text: string): string | null {
  const counts = new Map<string, number>();
  for (const word of text.toLowerCase().match(/[\p{L}']+/gu) ?? []) {
    const language = LANGUAGE_OF_WORD.get(word);
    if (language) counts.set(language, (counts.get(language) ?? 0) + 1);
  }
  const [first, second] = [...counts].sort((a, b) => b[1] - a[1]);
  if (!first || first[1] < MIN_HITS || (second && first[1] < 2 * second[1])) return null;
  return first[0];
}

/**
 * Sentences in a language the conversation is not in. The agent's language is the one its
 * first clear sentence is in; a sentence passes in that language or in the one the caller
 * spoke in that turn, so an agent that follows a caller who switched passes, and one that
 * drifts away from both on its own does not.
 */
function languageSwitches(turns: readonly ScenarioTurn[]): string[] {
  let agent: string | null = null;
  const found: string[] = [];
  for (const turn of turns) {
    const caller = turn.caller === null ? null : languageOf(turn.caller);
    for (const sentence of sentences(agentWords(turn))) {
      const language = languageOf(sentence);
      if (language === null) continue;
      if (agent === null || language === agent || language === caller) {
        agent = language;
        continue;
      }
      found.push(`${label(turn)} switches to ${language} (the conversation is in ${caller ?? agent}): ${quoted(sentence)}`);
      break;
    }
  }
  return found;
}

export const SPOKEN_CHECKS = {
  promise: "no announced action that the agent never took",
  falseSuccess: "no claim that an action went through when it did not",
  markup: "no tags or stage directions in a reply",
  language: "the agent stays in the conversation's language",
} as const;

/** What each spoken check found, by check: an empty list passes. */
export function spokenFindings(turns: readonly ScenarioTurn[]): Record<keyof typeof SPOKEN_CHECKS, string[]> {
  const ranBefore = new Set<string>();
  const promise: string[] = [];
  const falseClaims: string[] = [];
  const markup: string[] = [];
  for (const turn of turns) {
    const unkept = unkeptPromise(turn);
    if (unkept) promise.push(`${label(turn)} ends on ${quoted(unkept)}, and no tool ran after it`);
    const claim = falseSuccess(turn, ranBefore);
    if (claim) falseClaims.push(`${label(turn)} says ${quoted(claim)}, but ${notDoneReason(turn, ranBefore)}`);
    const tag = markupIn(turn);
    if (tag) markup.push(`${label(turn)} says ${quoted(tag)}, which a voice reads out`);
    for (const call of turn.toolCalls) if (call.ok) ranBefore.add(inputKey(call));
  }
  return { promise, falseSuccess: falseClaims, markup, language: languageSwitches(turns) };
}

function notDoneReason(turn: ScenarioTurn, ranBefore: ReadonlySet<string>): string {
  if (turn.confirmation !== null && !turn.confirmation.ran) {
    return `${turn.confirmation.tool} did not run: the caller's answer was ${turn.confirmation.verdict === "no" ? "a no" : "not a clear yes"}`;
  }
  const call = turn.toolCalls.find((candidate) => !candidate.ok && !FRAMEWORK_TOOLS.has(candidate.name) && !ranBefore.has(inputKey(candidate)))!;
  if (call.heldFor !== undefined) return `${call.name} is still waiting for the caller's yes`;
  return `${call.name} did not go through: ${call.result?.message ?? "no reason given"}`;
}
