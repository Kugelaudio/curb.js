import { blockComponentNames } from "../blocks/registry.js";
import type { PreviewAgent } from "../server/protocol.js";
import { skillLocks } from "./skill-lock.js";
import type { StoreFlags } from "./skill-state.js";
import { parseSkillBlueprint, skillLinkAvailability, type SkillBlueprint } from "./skill-blueprint.js";

/**
 * Does the skill SOURCE use interactive framework features — hooks
 * (state/templating), tools, pattern blocks, or links to other skills?
 * Source-based on purpose: a compiled snapshot only shows the CURRENT state,
 * so a conditionally rendered tool (e.g. an intake gated behind a procedure)
 * would misclassify as static text. Block component names come from the
 * block registry, so a new block is picked up here automatically.
 */
const INTERACTIVE_COMPONENTS = ["Tool", "Skill", ...blockComponentNames()];
const INTERACTIVE_SOURCE = new RegExp(
  `\\buse[A-Z]\\w*\\s*\\(|<(${INTERACTIVE_COMPONENTS.join("|")})\\b`,
);

/** What the preview shows of the active agent beyond its compiled context, all of it
 * derived from the source text the server sends ({@link PreviewAgent}). Static and
 * best-effort, like any source analysis: it shows what exists, not what is open now. */
export type AgentOutline = {
  /** Every skill's route path, sorted. */
  skillPaths: string[];
  /** Skills whose pages are interactive (state, tools, procedures, sub-skill links)
   * rather than static text: the skill's icon. */
  interactivePaths: ReadonlySet<string>;
  /** Skills every link to which waits, or may wait, for something to happen in the conversation
   * (a later step of a procedure, a condition a tool changes). */
  gatedPaths: ReadonlySet<string>;
  /** Each skill's static blueprint (every affordance and its gate, inactive branches
   * included): the tree's tools, the lock reasons and the graph. */
  blueprints: ReadonlyMap<string, SkillBlueprint>;
  /** The agent module's blueprint: the tools that are always available. */
  agentBlueprint: SkillBlueprint;
  skillMetadata: ReadonlyMap<string, { title?: string; description?: string; icon?: string }>;
  suggestedPrompts: string[];
  chatPlaceholder: string;
};

export function agentOutline(agent: PreviewAgent): AgentOutline {
  const blueprints = new Map(agent.skills.map((skill) => [skill.path, parseSkillBlueprint(skill.source)]));
  const conditional = new Set<string>();
  const unconditional = new Set<string>();
  const agentBlueprint = parseSkillBlueprint(agent.source);
  for (const blueprint of [agentBlueprint, ...blueprints.values()]) {
    const links = skillLinkAvailability(blueprint);
    for (const to of links.conditional) conditional.add(to);
    for (const to of links.unconditional) unconditional.add(to);
  }
  return {
    skillPaths: agent.skills.map((skill) => skill.path),
    interactivePaths: new Set(
      agent.skills.filter((skill) => INTERACTIVE_SOURCE.test(skill.source)).map((skill) => skill.path),
    ),
    gatedPaths: new Set([...conditional].filter((path) => !unconditional.has(path))),
    blueprints,
    agentBlueprint,
    skillMetadata: new Map(
      agent.skills.map((skill) => [
        skill.path,
        {
          title: skill.meta?.title,
          description: skill.meta?.description,
          ...(skill.meta?.icon ? { icon: skill.meta.icon } : {}),
        },
      ]),
    ),
    suggestedPrompts: agent.preview.suggestedPrompts ?? [],
    chatPlaceholder: agent.preview.chatPlaceholder ?? "Message your agent…",
  };
}

/** An outline as the conversation stands. */
export type CurrentOutline = AgentOutline & {
  /** The gated skills whose condition is known not to be met. */
  lockedPaths: ReadonlySet<string>;
};

/** The outline with its conditions read against what the shared stores hold now, so a tool
 * whose condition is met no longer counts as locked. */
export function outlineNow(outline: AgentOutline, flags: StoreFlags): CurrentOutline {
  const now = (blueprint: SkillBlueprint): SkillBlueprint =>
    blueprint.state ? { ...blueprint, state: blueprint.state.withStore(flags) } : blueprint;
  const blueprints = new Map([...outline.blueprints].map(([path, blueprint]) => [path, now(blueprint)]));
  const agentBlueprint = now(outline.agentBlueprint);
  const locked = [...outline.gatedPaths].filter((path) => skillLocks(path, blueprints, agentBlueprint).length > 0);
  return { ...outline, blueprints, agentBlueprint, lockedPaths: new Set(locked) };
}
