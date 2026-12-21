import type { AgentSiteRuntime } from "../runtime.js";
import type { ToolCallOutcome, ToolDefinition, ToolResult } from "../types.js";
import type { AgentChatMessage, AgentRunRequest, AgentRunResponse, AgentToolCallRecord } from "./types.js";

/**
 * Actions that run only on the caller's yes (`<Tool confirm>`).
 *
 * The model's call of such a tool never runs it. The session says the tool's read-back and
 * then holds ONE pending action; once the caller heard the read-back, their next words are
 * checked against it by one small call on the agent's own LLM, and only a yes runs the
 * tool, in code, as a call of its own. Words said before the read-back was heard to its end
 * drop it. This module is the hold, that check, the lines the model reads and where a
 * transcript shows a held call; the session owns the pending action and the transcript.
 */

/** A call of a `confirm` tool that waits for the caller's answer. A session holds at most one. */
export type PendingConfirmation = {
  toolName: string;
  /** The model's input, validated when the call was held. */
  input: Record<string, unknown>;
  /** The question the caller heard, word for word. */
  readBack: string;
  /** The held call's id. The id of the call the caller's yes makes is derived from it
   * ({@link confirmedCallId}), so it is unique in the conversation however many processes
   * continue it. */
  toolCallId: string;
  /** The skill the held tool came from; none for a global tool. A yes runs the tool only
   * while that skill still owns its name. */
  skillPath?: string;
  /** The action this one replaced when it was held. It will not run. */
  replaces?: { toolName: string; readBack: string };
  /** How many of the session's inputs had arrived when the caller was asked. An input already
   * waiting then was said before the question, so it neither answers nor drops it. */
  heldAt: number;
  /** How many inputs had arrived when the caller had heard the read-back to its end: as it is
   * said on text, and on a voice host once it reports the reply played to its end. Unset until
   * then. Only a later input answers it; the caller's words before that drop it. */
  heardAt?: number;
  /** How many of the caller's answers to it were unclear so far. The question stays open for
   * {@link UNCLEAR_ANSWERS} of them, then it is dropped: a question the conversation moved past
   * must never be answered by a yes meant for something else. Unset for none. */
  unclear?: number;
};

/** How many unclear answers an open question takes before it is dropped. */
export const UNCLEAR_ANSWERS = 2;

/** A held call before the session asks the caller: everything but when. */
export type HeldCall = Omit<PendingConfirmation, "heldAt" | "heardAt" | "unclear">;

/** How the caller's words answer the read-back. Anything not clearly yes or no is unclear. */
export type ConfirmationVerdict = "yes" | "no" | "unclear";

const CHECK_TITLE = "confirmation";

const CHECK_INSTRUCTION = [
  "You judge one answer on a call. The agent read an action back to the caller as a question, and the caller answered.",
  "Reply with exactly one word, in English:",
  "yes: the caller clearly agrees to the action as it was read back.",
  "no: the caller declines, wants to stop, or corrects or changes any detail.",
  "unclear: anything else, such as a question, another topic, or a hesitant or partial answer.",
].join("\n");

/** The check of the caller's `answer` to `readBack`: a short instruction and the two texts,
 * with no tools and no transcript, so it stays small and fast. */
export function confirmationRequest(readBack: string, answer: string): AgentRunRequest {
  return {
    systemPrompt: CHECK_INSTRUCTION,
    skillTitle: CHECK_TITLE,
    stateSnapshot: [`question: ${readBack}`, `answer: ${answer}`],
    tools: [],
    messages: [],
  };
}

/** Whether `request` is the confirmation check, for a transport that answers it differently
 * (a smaller model, a test double). */
export function isConfirmationRequest(request: AgentRunRequest): boolean {
  return request.skillTitle === CHECK_TITLE && request.systemPrompt === CHECK_INSTRUCTION;
}

/** Normalized words of an answer: lower case, letters and digits only, single spaces. */
function wordsOf(answer: string): string {
  return answer.toLowerCase().replace(/[’`´]/g, "'").replace(/[^\p{L}\p{N}']+/gu, " ").trim();
}

/** Answers that are a plain yes on their own, in the languages the framework speaks most. */
const PLAIN_YES = [
  "yes", "yeah", "yep", "yup", "yes please", "sure", "correct", "right", "exactly", "ok", "okay", "alright",
  "that's right", "thats right", "that is right", "that's correct", "that is correct", "go ahead", "please do",
  "sounds good", "perfect", "absolutely", "of course", "do it", "please", "yes it is", "it is", "confirmed",
  "ja", "jawohl", "jo", "jep", "ja bitte", "bitte", "genau", "richtig", "korrekt", "stimmt", "das stimmt",
  "das ist richtig", "das ist korrekt", "passt", "das passt", "gerne", "gern", "perfekt", "klar", "natürlich",
  "auf jeden fall", "machen sie das", "mach das", "in ordnung", "einverstanden", "ja doch",
  "no problem", "no worries", "why not", "kein problem", "warum nicht", "gerne doch",
  "oui", "si", "sí", "claro", "certo", "ja hoor", "prima",
];

/** Answers that are a plain no on their own. */
const PLAIN_NO = [
  "no", "nope", "nah", "no thanks", "no thank you", "not now", "cancel", "stop", "don't", "do not",
  "nein", "nee", "nö", "nein danke", "lieber nicht", "abbrechen", "stopp", "non", "nicht",
];

const phrases = (list: readonly string[]) =>
  [...list].sort((a, b) => b.length - a.length).map((phrase) => phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
const ONLY_YES = new RegExp(`^(?:(?:${phrases(PLAIN_YES)})(?: |$))+$`, "u");
const ONLY_NO = new RegExp(`^(?:(?:${phrases(PLAIN_NO)})(?: |$))+$`, "u");

/**
 * Words that keep an answer from being a clear yes, whatever else it says: the caller holds the
 * call ("ja, Moment", "yes, wait"), hedges ("yes, but"), or changes a detail ("actually, make it
 * Monday"). Each is a whole word.
 */
const NOT_YET = [
  "wait", "moment", "minute", "second", "sec", "hold", "hang", "but", "actually", "instead", "rather", "change",
  "not", "don't", "dont", "isn't", "no", "never", "maybe", "perhaps", "hmm", "hm", "uh", "erm",
  "warte", "warten", "wart", "sekunde", "augenblick", "aber", "eigentlich", "lieber", "stattdessen",
  "statt", "nicht", "kein", "keine", "nein", "ändern", "halt", "stopp", "vielleicht", "ähm", "äh", "momentchen",
  "attendez", "pero", "espera", "momento", "aspetta", "ma", "maar", "wacht",
];
const HOLDS = new RegExp(`(?:^| )(?:${phrases(NOT_YET)})(?= |$)`, "u");
/** Affirmative phrases made of words that otherwise hold: "no problem", "warum nicht". */
const AFFIRMING = new RegExp(`(?:^| )(?:no problem|no worries|why not|kein problem|warum nicht)(?= |$)`, "gu");
const holds = (words: string) => HOLDS.test(words.replace(AFFIRMING, " "));

/**
 * The verdict an answer gives without asking a model, or null when it takes the check: a plain
 * yes ("Yes.", "Ja, genau.") is a yes, a plain no is a no, and a yes that holds, hedges or
 * changes something ("Ja, Moment", "Yes, but make it Monday") is never a yes. The same words
 * always give the same verdict, and a plain yes costs no model call.
 */
export function quickVerdict(answer: string): ConfirmationVerdict | null {
  const words = wordsOf(answer);
  if (!words) return "unclear";
  if (holds(words)) {
    if (ONLY_NO.test(words)) return "no";
    return null;
  }
  if (ONLY_YES.test(words)) return "yes";
  if (ONLY_NO.test(words)) return "no";
  return null;
}

/** The check's verdict, held to the caller's words: a yes from an answer that holds, hedges or
 * changes a detail is unclear. */
export function guardVerdict(answer: string, verdict: ConfirmationVerdict): ConfirmationVerdict {
  return verdict === "yes" && holds(wordsOf(answer)) ? "unclear" : verdict;
}

/** The verdict in the check's reply: its first word when that is yes or no, else unclear. */
export function readVerdict(reply: string): ConfirmationVerdict {
  const word = reply.toLowerCase().match(/[a-z]+/)?.[0];
  return word === "yes" || word === "no" ? word : "unclear";
}

/**
 * Ask the agent's own LLM client the check `request` ({@link confirmationRequest}). A check
 * that fails, or does not answer within `timeoutMs`, counts as unclear and `failed` says
 * why; one that `signal` cancels rejects, so a cancelled turn stays cancelled.
 */
export async function checkAnswer(
  llm: (request: AgentRunRequest) => Promise<AgentRunResponse>,
  request: AgentRunRequest,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ verdict: ConfirmationVerdict; failed?: { error: unknown } }> {
  signal.throwIfAborted();
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new Error(`The confirmation check did not answer within ${timeoutMs} ms.`)),
    timeoutMs,
  );
  const check = AbortSignal.any([signal, deadline.signal]);
  let onAbort = () => {};
  try {
    const response = await new Promise<AgentRunResponse>((resolve, reject) => {
      onAbort = () => reject(check.reason);
      check.addEventListener("abort", onAbort, { once: true });
      llm({ ...request, signal: check }).then(resolve, reject);
    });
    return { verdict: readVerdict(response.text) };
  } catch (error) {
    signal.throwIfAborted();
    return { verdict: "unclear", failed: { error } };
  } finally {
    clearTimeout(timer);
    check.removeEventListener("abort", onAbort);
  }
}

/**
 * Why the model's call of a `confirm` tool did not run, on its record. The step is published
 * with it before the tool reads the call back, so no stored copy shows the call as one that
 * ran; the read-back is added once the tool said it.
 */
export function heldMark(readBack?: string): string {
  return readBack === undefined
    ? "Not run: held for the caller's yes."
    : `Not run: held for the caller's yes to "${readBack}".`;
}

/**
 * Hold the model's call of a `confirm` tool instead of running it: the tool reads the
 * input back, and that is the action to ask the caller about (`held`), in place of
 * `current`. Wrong input comes back as the failed result the model corrects from. The
 * record is marked as not run either way, so rewind never replays it into a run. The skill
 * is the one whose tool reads the call back now: an earlier call of the same step may have
 * loaded another one.
 */
export async function holdCall(
  runtime: Pick<AgentSiteRuntime, "readBack" | "toolDefinition">,
  toolCall: AgentToolCallRecord,
  current: PendingConfirmation | null,
): Promise<{ toolCall: AgentToolCallRecord; outcome: ToolCallOutcome; held?: HeldCall }> {
  const skillPath = runtime.toolDefinition(toolCall.name)?.skillPath;
  const asked = await runtime.readBack(toolCall.name, toolCall.input);
  const record: AgentToolCallRecord = {
    id: toolCall.id,
    name: toolCall.name,
    input: toolCall.input,
    ...(skillPath ? { skillPath } : {}),
  };
  if ("result" in asked) {
    const invalid = asked.result.message ?? `Invalid input for "${toolCall.name}".`;
    return { toolCall: { ...record, invalid }, outcome: { result: asked.result, contextDiff: [] } };
  }
  const held: HeldCall = {
    toolName: toolCall.name,
    input: toolCall.input,
    readBack: asked.readBack,
    toolCallId: toolCall.id,
    ...(skillPath ? { skillPath } : {}),
    // Another tool's open question goes unanswered: say so. The same tool again is a correction.
    ...(current && current.toolName !== toolCall.name
      ? { replaces: { toolName: current.toolName, readBack: current.readBack } }
      : {}),
  };
  return {
    toolCall: { ...record, invalid: heldMark(held.readBack), heldFor: held.readBack },
    outcome: { result: heldResult(held), contextDiff: [] },
    held,
  };
}

/**
 * The id of the call a caller's yes makes: nine letters and digits, from a hash of the held
 * call's id. Providers replay it to the model, and Mistral refuses every other shape, so the
 * turn would fail after the tool already ran. No `node:crypto`: this also runs in the browser.
 */
function confirmedCallId(heldId: string): string {
  let low = 0x811c9dc5;
  let high = 0x1b873593;
  for (let index = 0; index < heldId.length; index += 1) {
    const code = heldId.charCodeAt(index);
    low = Math.imul(low ^ code, 0x01000193);
    high = Math.imul(high ^ code, 0xcc9e2d51);
  }
  const digits = `${(low >>> 0).toString(36)}${(high >>> 0).toString(36)}`;
  return `y${digits.padEnd(8, "0").slice(0, 8)}`;
}

/**
 * The record of the call the caller's yes makes: the held input, confirmed by `words`, with
 * an id derived from the held call's. Marked as not
 * run when the tool left the context after it was held, or its name now belongs to another
 * skill than the one the caller was asked about.
 */
export function confirmedCall(
  runtime: Pick<AgentSiteRuntime, "toolDefinition">,
  pending: PendingConfirmation,
  words: string,
): AgentToolCallRecord {
  const definition = runtime.toolDefinition(pending.toolName);
  const owner = (path: string | undefined) => (path ? `skill "${path}"` : "the global tools");
  const invalid = !definition
    ? `${pending.toolName} is not available anymore, so nothing was done.`
    : definition.skillPath !== pending.skillPath
      ? `The ${pending.toolName} the caller said yes to belonged to ${owner(pending.skillPath)}; that name now belongs to ` +
        `${owner(definition.skillPath)}, so nothing was done. Call it again if the caller still wants it.`
      : undefined;
  return {
    id: confirmedCallId(pending.toolCallId),
    name: pending.toolName,
    input: pending.input,
    ...(pending.skillPath ? { skillPath: pending.skillPath } : {}),
    ...(invalid ? { invalid } : {}),
    confirmedBy: words,
  };
}

/**
 * The held call whose read-back is `messages[index]`: the assistant's words right after the
 * tool results of the step that held the call. Null for any other message.
 */
export function heldCallOf(messages: readonly AgentChatMessage[], index: number): AgentToolCallRecord | null {
  const readBack = messages[index];
  if (readBack?.role !== "assistant" || readBack.toolCalls?.length) return null;
  let at = index - 1;
  while (messages[at]?.role === "tool") at -= 1;
  const step = messages[at];
  if (at === index - 1 || step?.role !== "assistant") return null;
  return step.toolCalls?.find((call) => call.heldFor !== undefined) ?? null;
}

/** Whether the newest reply in `messages` is the read-back of `pending`. */
export function newestReplyAsks(messages: readonly AgentChatMessage[], pending: HeldCall): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "assistant" && message.content) return heldCallOf(messages, index)?.id === pending.toolCallId;
  }
  return false;
}

/**
 * The action a transcript ends asking about: its last message is the read-back of a held
 * call that no voice host reported cut off. A session rebuilt from the transcript (rewind,
 * reopening a stored conversation) asks it again, so the caller's next words answer it.
 */
export function heldAtEnd(messages: readonly AgentChatMessage[]): HeldCall | null {
  const call = heldCallOf(messages, messages.length - 1);
  const readBack = messages.at(-1);
  if (!call?.heldFor || readBack?.role !== "assistant" || readBack.interruption) return null;
  return {
    toolName: call.name,
    input: call.input,
    readBack: call.heldFor,
    toolCallId: call.id,
    ...(call.skillPath ? { skillPath: call.skillPath } : {}),
  };
}

/** The result the model gets for its own call of a `confirm` tool: nothing happened yet. */
export function heldResult(held: HeldCall): ToolResult {
  return {
    ok: false,
    message:
      `Held, not run: nothing has happened yet. The caller is now asked "${held.readBack}". ` +
      `If they say yes, ${held.toolName} runs and you get its result; until then never say or imply that it is done.` +
      replacedNote(held),
  };
}

/** Names the open question a hold replaced, which now goes unanswered. */
function replacedNote({ replaces }: HeldCall): string {
  return replaces ? ` This replaces the held ${replaces.toolName} ("${replaces.readBack}"); it will not run.` : "";
}

/** The answer to end_call in a step that asks the caller: their answer is still to come. */
export const CALL_STAYS_OPEN = "Not run: the call stays open while the caller is asked to confirm.";

/** The answer to a second `confirm` call in a step that already asks the caller. */
export function oneQuestionAtATime(held: HeldCall): string {
  return `Not run: this turn already asks the caller about ${held.toolName}. One question at a time; call it again after they answered.`;
}

/** The line in the model's current context while an action waits for the caller. */
export function pendingLine(pending: PendingConfirmation): string {
  return (
    `Waiting for the caller to confirm: "${pending.readBack}" (${pending.toolName}). ` +
    `It runs only when the caller says yes; it has not run yet.${replacedNote(pending)}`
  );
}

/** What the model learns when the caller spoke before the read-back played to its end: the
 * question was not asked. */
export function cutReadBackNote(pending: PendingConfirmation): string {
  return (
    `The caller cut off the question "${pending.readBack}" before its end, so it was not asked and nothing was done. ` +
    `Call ${pending.toolName} again so the whole question is read back.`
  );
}

/** What the model learns when the caller's answer was no. */
export function declinedNote(pending: PendingConfirmation, words: string): string {
  return (
    `The caller did not confirm: "${words}". Nothing was done; ${pending.toolName} did not run. ` +
    `If they changed a detail, call ${pending.toolName} again with it, so the new details are read back.`
  );
}

/** Whether the caller's unclear answer drops `pending`: it already had its last unclear answer
 * ({@link UNCLEAR_ANSWERS}). */
export function unclearDrops(pending: PendingConfirmation): boolean {
  return (pending.unclear ?? 0) + 1 >= UNCLEAR_ANSWERS;
}

/** What the model learns when the caller's answer was neither a clear yes nor a no. */
export function unclearNote(pending: PendingConfirmation, words: string): string {
  if (unclearDrops(pending)) {
    return (
      `The caller's answer was again not a clear yes: "${words}". Nothing was done, and ${pending.toolName} will not run on this question. ` +
      `If the caller still wants it, call ${pending.toolName} again, with any detail they changed, so it is read back once more.`
    );
  }
  return (
    `The caller's answer was not a clear yes: "${words}". Nothing was done yet; ${pending.toolName} still waits for their yes. ` +
    `If they changed a detail, call ${pending.toolName} again with it; otherwise ask once more, briefly.`
  );
}

/** What the model learns when the action the caller said yes to failed: nothing was done. */
export function failedAfterYesNote(pending: Pick<PendingConfirmation, "toolName">): string {
  return (
    `${pending.toolName} failed after the caller's yes, so it was not done. ` +
    "Tell the caller it did not go through, and never say or imply that it is done."
  );
}

/** A canonical key of a call: its tool and input, with object keys in order. */
export function callKey(name: string, input: Record<string, unknown>): string {
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : typeof value === "object" && value !== null
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
          )
        : value;
  return `${name} ${JSON.stringify(canonical(input))}`;
}

/** The answer to a `confirm` call whose exact input already ran on the caller's yes in this
 * conversation: asking again could do it twice. */
export function alreadyDone(name: string, result: string | undefined): string {
  return (
    `Not run: ${name} already ran with exactly this input after the caller's yes` +
    (result ? ` ("${result}")` : "") +
    ". It is done; do not ask again. Call it with different details only if the caller wants another one."
  );
}

/** A `confirm` tool as the model sees it: its description says that a call asks the caller
 * first, so the model neither asks for the confirmation itself nor reports a held call as done. */
export function withConfirmNote(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    description:
      `${tool.description} Calling this tool does not run it yet: the caller first hears its details read back and must say yes. ` +
      "Call it as soon as you have the details, without asking for that confirmation yourself, and never say it is done before you see its result.",
  };
}
