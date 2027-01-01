import { optionalStringProp, stringProp, textContent } from "../../semantic-node.js";
import type { SemanticNode } from "../../types.js";
import {
  defineBlock,
  type BlockBlueprintApi,
  type BlockCompileApi,
  type BlockCompileResult,
  type BlockRegion,
  type BlueprintAstNode,
  type BlueprintSection,
} from "../types.js";

export type SituationStep = {
  title: string;
  tool?: string;
  /** When this way is the one to take; only on the options of a decision. */
  condition?: string;
  /** The ways a decision can go. */
  options?: SituationStep[];
};

export type SituationPayload = {
  when: string;
  summary?: string;
  event?: string;
  icon?: string;
  /** "now": it is happening. "other": it is not, the model does not get it. "possible": the
   * model decides by `when`. */
  state: "now" | "other" | "possible";
  steps: SituationStep[];
  also: string[];
};

const PROSE = new Set(["agent-text-node", "agent-instruction", "agent-text"]);

/** A sentence's end where the author left it out. */
function sentence(text: string): string {
  return /[.!?:]$/.test(text) ? text : `${text}.`;
}

/** A condition reads on after "If": "One charge fits" becomes "one charge fits", "VAT" stays. */
function midSentence(text: string): string {
  return /^[A-Z](?![A-Z])/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

/**
 * Serialize a situation. The MODEL gets one line that says when it applies and one per step,
 * with the step's tool and details; nothing of it while the situation is not the one happening.
 * The PREVIEW gets the steps with their tools in every state, and lists those tools itself.
 */
function compileSituation(node: SemanticNode, api: BlockCompileApi): BlockCompileResult<SituationPayload> {
  const active = node.props.active;
  const payload: SituationPayload = {
    when: stringProp(node, "when"),
    summary: optionalStringProp(node, "summary"),
    event: optionalStringProp(node, "event"),
    icon: optionalStringProp(node, "icon"),
    state: active === true ? "now" : active === false ? "other" : "possible",
    steps: [],
    also: Array.isArray(node.props.also) ? node.props.also.filter((name) => typeof name === "string") : [],
  };
  const told = payload.state !== "other";
  const say = (text: string) => {
    if (told) api.addContent(text);
  };

  const { regions, rest } = api.regions(node);
  const about = [payload.when, payload.summary].filter((text) => text !== undefined).map(sentence).join(" ");
  say(`Situation${payload.state === "now" ? " [happening now]" : ""}: ${about}`);

  /** The step's words for the model; what it holds besides prose compiles in its place. */
  const read = (region: BlockRegion) => {
    const step: SituationStep = {
      title: stringProp(region.node, "title"),
      tool: optionalStringProp(region.node, "tool"),
      condition: optionalStringProp(region.node, "if"),
    };
    const inner = api.regions(region.node).rest;
    const details = textContent({ ...region.node, children: inner.filter((child) => PROSE.has(child.type)) });
    const other = inner.filter((child) => !PROSE.has(child.type));
    const title = step.tool ? `${step.title} (${step.tool}).` : sentence(step.title);
    return { step, line: details ? `${title} ${details}` : title, other };
  };

  for (const region of regions) {
    const { step, line, other } = read(region);
    const lines = [`Step ${payload.steps.length + 1}: ${line}`];
    if (region.name === "decide") {
      step.options = [];
      for (const way of api.regions(region.node).regions) {
        const option = read(way);
        step.options.push(option.step);
        other.push(...option.other);
        const condition = option.step.condition;
        lines.push(condition ? `- If ${midSentence(condition)}: ${option.line}` : `- ${option.line}`);
      }
    }
    payload.steps.push(step);
    say(lines.join("\n"));
    if (told) api.compileChildren(other);
  }
  if (payload.also.length > 0) say(`At any point you can also use: ${payload.also.join(", ")}.`);
  if (told) api.compileChildren(rest);

  return { payload, claimedTools: situationTools(payload) };
}

/** Every tool a situation names, once. */
function situationTools(payload: SituationPayload): string[] {
  const named = payload.steps.flatMap((step) => [step.tool, ...(step.options ?? []).map((option) => option.tool)]);
  return [...new Set([...named, ...payload.also])].filter((name) => name !== undefined);
}

function stepSections(nodes: BlueprintAstNode[], api: BlockBlueprintApi): BlueprintSection[] {
  const sections: BlueprintSection[] = [];
  for (const child of nodes) {
    const name = api.name(child);
    if (name !== "Do" && name !== "Decide") {
      api.walk(child);
      continue;
    }
    const section: BlueprintSection = {
      id: `step-${sections.length + 1}`,
      label: api.attr(child, "if") ?? api.attr(child, "title") ?? (name === "Decide" ? "Decide" : "step"),
      children: [],
    };
    if (name === "Decide") {
      section.children.push({
        kind: "block",
        block: "situation",
        label: section.label,
        relation: "oneOf",
        sections: stepSections(api.children(child), api),
        children: [],
      });
    } else {
      for (const inner of api.children(child)) api.walk(inner, section.children);
    }
    sections.push(section);
  }
  return sections;
}

export const situationBlock = defineBlock<SituationPayload>({
  id: "situation",
  compile: compileSituation,
  blueprint: {
    Situation(node, api) {
      api.emit({
        kind: "block",
        block: "situation",
        label: api.attr(node, "when") ?? "situation",
        relation: "sequence",
        sections: stepSections(api.children(node), api),
        children: [],
      });
    },
  },
});
