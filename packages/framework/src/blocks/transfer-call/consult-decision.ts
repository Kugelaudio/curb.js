import type { AgentRunRequest, AgentRunResponse } from "../../llm/types.js";
import type { ToolDefinition } from "../../types.js";

/**
 * The model's reading of one reply in a warm transfer's consultation: a structured decision, so
 * nothing is read from the words themselves. The request carries the consultation so far and one
 * tool, {@link CONSULT_DECISION_TOOL}; the decision is that tool's `decision`, from a fixed enum.
 * A reply without a valid call of it reads as `unclear`, which `warm.ts` counts.
 *
 * The tool asks first whether the words greet (`greets`), then what kind of reply it is (`reply`),
 * then what it means. Only a reply that answers the question can be a yes: someone who greets, or
 * checks whether anyone is there, has agreed to nothing, whatever word they begin with
 * ("Ja, hallo?"). A yes the model gives a reply it does not call an answer reads as `unclear`,
 * and the caller is not put through. That holds for a yes that names no kind too: the kind is
 * what says the person answered the question.
 *
 * A model calls "Ja, hallo." an answer and a yes, for the yes in it, whatever the instruction
 * says. So the kind alone does not decide: the model reports the greeting as a fact of its own,
 * and a yes is taken only for an answer it says does not greet. Someone who greets and agrees in
 * one breath is asked the short question once more, and their plain yes puts the caller through.
 * Whether the words greet is the model's reading, like everything else here; what follows from
 * it is fixed in code.
 */

/** What the model reads one reply of the person as. */
export type ConsultDecision = "yes" | "no" | "unclear" | "voicemail";

export const CONSULT_DECISION_TOOL = "decide_transfer";

const DECISIONS: readonly ConsultDecision[] = ["yes", "no", "unclear", "voicemail"];

/** What kind of reply the person's latest words are. Only an `answer` can be a yes. */
const REPLY_KINDS = ["answer", "greeting", "question", "other"] as const;
export type ConsultReplyKind = (typeof REPLY_KINDS)[number];

const TITLE = "warm transfer consultation";

const INSTRUCTION = [
  "You are on a phone call for an agent who wants to put a caller through to the person you called.",
  "You told the person who is calling and why, and asked whether they can take the call now.",
  `Read the consultation below and call ${CONSULT_DECISION_TOOL} once with what the person's latest reply means. Never answer with text.`,
  "greets: whether their latest words contain a greeting or a check whether someone is there, whatever else they say. Decide this first.",
  "reply: what kind of reply their latest words are.",
  "- answer: they answer your question whether they can take the call now.",
  "- greeting: they greet you, or check whether someone is there, and say nothing about taking the call.",
  "- question: they ask you something.",
  "- other: anything else.",
  "Someone who greets or says they are listening has not agreed to anything, also when it begins with a word like yes, as when a person picks up a phone. That is a greeting, and its decision is unclear. A yes beside a greeting is not an agreement: its decision is unclear, and you ask again. A plain yes to your question is a yes.",
  "decision:",
  "- yes: they agree to take the call now, in any words. Only an answer can be a yes.",
  "- no: they cannot or will not take it now.",
  "- voicemail: a mailbox, an answering machine or a recorded announcement answered, not a person.",
  "- unclear: anything else, such as a greeting, a question or a reply you cannot place.",
  'A reply marked "began while you were still speaking" was started before the person had heard all you said. It is never a yes: read it as unclear and ask your question again, unless it is a clear no or a mailbox.',
  "say: the one short sentence you say to the person next, in the language they speak.",
  "- yes: that you are putting the caller through now. Do not say goodbye: they stay on the line and talk to the caller next.",
  "- no: thank them and say goodbye.",
  "- unclear: answer their question if they asked one, then ask again whether they can take the call now.",
  "- voicemail: leave it empty.",
  "ask: one short question that asks the person again whether they can take the call now, in the language they speak. Always give it: it is said when your question has to be repeated.",
  "bye: one short sentence that thanks the person and says goodbye, in the language they speak, and says nothing about putting the caller through. Always give it: it is said when the call with them ends without an answer.",
].join("\n");

const DECISION_TOOL: ToolDefinition = {
  id: CONSULT_DECISION_TOOL,
  name: CONSULT_DECISION_TOOL,
  description: "Record what the person's latest reply means and what you say to them next.",
  scope: "runtime",
  inputSchema: {
    type: "object",
    properties: {
      greets: {
        type: "boolean",
        description:
          "Whether the latest words contain a greeting or a check whether someone is there, whatever else they say.",
      },
      reply: {
        type: "string",
        enum: [...REPLY_KINDS],
        description:
          "What kind of reply the latest words are: an answer to your question, a greeting or a check whether someone is there, a question, or something else.",
      },
      decision: {
        type: "string",
        enum: [...DECISIONS],
        description: "What the latest reply means. Only an answer can be a yes.",
      },
      say: {
        type: "string",
        description: "The one sentence you say to the person next; empty for voicemail.",
      },
      ask: {
        type: "string",
        description: "One short question asking again whether they can take the call now, in their language.",
      },
      bye: {
        type: "string",
        description: "One short sentence that thanks them and says goodbye, in their language, without saying the caller is put through.",
      },
    },
    required: ["greets", "reply", "decision", "say", "ask", "bye"],
    additionalProperties: false,
  },
};

/** One line of the consultation: the agent's, or the person's at the transfer number. */
export type ConsultTurn = {
  speaker: "agent" | "target";
  text: string;
  /** The person began these words before the agent's line had played to its end. */
  overlapped?: boolean;
};

/** What the model decided about the latest reply, and the line it says next, when it wrote one. */
export type ConsultReading = {
  decision: ConsultDecision;
  say?: string;
  /** The short question that asks again, for when the agent's question has to be repeated. */
  ask?: string;
  /** The goodbye, for when the consultation ends on a reply that is no answer: `say` is then no
   * last word. The model's line for an unclear reply is only said where it answers a question
   * the person asked (`warm.ts`); it has said that the caller is put through beside a reply it
   * called a greeting. */
  bye?: string;
  /** What kind of reply the model called it, when it said. */
  reply?: ConsultReplyKind;
  /** Whether the model said the reply contains a greeting or a check whether someone is there,
   * when it said. */
  greets?: boolean;
  /** The model's own decision, when this reading did not take it (a yes to a reply it did not
   * call an answer). */
  modelDecision?: ConsultDecision;
};

/** The request that reads the person's latest reply: the instruction, the consultation and the tool. */
export function consultDecisionRequest(turns: readonly ConsultTurn[]): AgentRunRequest {
  return {
    systemPrompt: INSTRUCTION,
    skillTitle: TITLE,
    stateSnapshot: turns.map((turn) => {
      if (turn.speaker === "agent") return `you: ${turn.text}`;
      return `person${turn.overlapped ? " (began while you were still speaking)" : ""}: ${turn.text}`;
    }),
    tools: [DECISION_TOOL],
    messages: [],
  };
}

/** Whether `request` is the consultation's decision, for a transport that answers it differently
 * (a smaller model, a test double). */
export function isConsultDecisionRequest(request: AgentRunRequest): boolean {
  return request.skillTitle === TITLE && request.systemPrompt === INSTRUCTION;
}

/** The decision in the model's response, from its call of the tool; null when it made no valid call. */
export function readConsultDecision(response: AgentRunResponse): ConsultReading | null {
  for (const call of response.toolCalls) {
    if (call.name !== CONSULT_DECISION_TOOL || call.error !== undefined) continue;
    const decision = DECISIONS.find((known) => known === call.input.decision);
    if (decision === undefined) continue;
    const say = typeof call.input.say === "string" ? call.input.say.trim() : "";
    const ask = typeof call.input.ask === "string" ? call.input.ask.trim() : "";
    // A yes counts only for a reply the model calls an answer and says does not greet. One it
    // calls a greeting, a question or something else is no agreement, and neither is one whose
    // kind it left out or made up, or one it did not say is free of a greeting: "Ja, hallo." is
    // how a phone is picked up. What is said next is the question again, never that the caller is
    // put through.
    const kind = REPLY_KINDS.find((known) => known === call.input.reply);
    const greets = typeof call.input.greets === "boolean" ? call.input.greets : undefined;
    const bye = typeof call.input.bye === "string" ? call.input.bye.trim() : "";
    const said = {
      ...(bye ? { bye } : {}),
      ...(kind === undefined ? {} : { reply: kind }),
      ...(greets === undefined ? {} : { greets }),
    };
    if (decision === "yes" && !(kind === "answer" && greets === false)) {
      return { decision: "unclear", ...(ask ? { say: ask, ask } : {}), ...said, modelDecision: decision };
    }
    return { decision, ...(say ? { say } : {}), ...(ask ? { ask } : {}), ...said };
  }
  return null;
}
