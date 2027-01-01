import { sectionWaits, type BlueprintNode, type BlueprintSection, type SkillBlueprint } from "./skill-blueprint.js";
import { changingNamesIn } from "./skill-state.js";

/**
 * Why a locked skill or tool is locked: what has to happen first, in one short sentence, and the
 * tools that make it happen. Read from the source blueprints, so it covers branches that are
 * not rendered right now.
 */
export type SkillLock = {
  /** "Unlocks with verify_member." */
  sentence: string;
  /** The skill that holds the link or the tool; null when the agent module does. */
  from: string | null;
  /** Tools in `from` that unlock it, when the source shows which. */
  unlockedBy: readonly string[];
};

/** Every place that links to `path` and waits, the agent module first; none once one of them
 * waits for nothing. */
export function skillLocks(
  path: string,
  blueprints: ReadonlyMap<string, SkillBlueprint>,
  agentBlueprint?: SkillBlueprint,
): SkillLock[] {
  const locks: SkillLock[] = [];
  const sources: [string | null, SkillBlueprint][] = [...blueprints];
  if (agentBlueprint) sources.unshift([null, agentBlueprint]);
  for (const [from, blueprint] of sources) {
    for (const { node, waitsFor } of places(blueprint)) {
      if (node.kind !== "skill" || node.to !== path) continue;
      if (!waitsFor) return [];
      if (!locks.some((other) => other.sentence === waitsFor.sentence)) locks.push({ from, ...waitsFor });
    }
  }
  return locks;
}

/** Each locked tool of one source with what it waits for. A tool the source also shows without
 * a condition waits for nothing, so it is not in here. `open`: the agent has the source open and
 * the caller asks about tools it does not have, so a condition nobody can read is not met. */
export function toolLocks(from: string | null, blueprint: SkillBlueprint, open = false): Map<string, SkillLock> {
  const locks = new Map<string, SkillLock>();
  const free = new Set<string>();
  for (const { node, waitsFor } of places(blueprint, open || undefined)) {
    if (node.kind !== "tool") continue;
    if (!waitsFor) free.add(node.label);
    else if (!locks.has(node.label)) locks.set(node.label, { from, ...waitsFor });
  }
  for (const name of free) locks.delete(name);
  return locks;
}

type Reason = Pick<SkillLock, "sentence" | "unlockedBy">;

/** Every node of a source with what has to happen before it shows; null when nothing does. */
function places(blueprint: SkillBlueprint, ifUnknown?: boolean): { node: BlueprintNode; waitsFor: Reason | null }[] {
  const found: { node: BlueprintNode; waitsFor: Reason | null }[] = [];
  const walk = (nodes: readonly BlueprintNode[], waitsFor: Reason | null) => {
    for (const node of nodes) {
      found.push({ node, waitsFor });
      walk(node.children, waitsFor);
      // The innermost section that waits decides: it is what this node waits for, while
      // outer sections are what its whole area waits for.
      for (const section of node.sections ?? []) {
        walk(
          section.children,
          sectionWaits(node, section, blueprint.state, ifUnknown) ? reason(node, section, blueprint) : waitsFor,
        );
      }
    }
  };
  walk(blueprint.nodes, null);
  return found;
}

function reason(
  block: BlueprintNode,
  section: BlueprintSection,
  { state }: SkillBlueprint,
): Reason {
  if (block.relation === "sequence") {
    return {
      sentence:
        section.id === "completed"
          ? `Unlocks once “${block.label}” is done.`
          : `Unlocks at the step “${section.label}”.`,
      unlockedBy: [],
    };
  }
  const names = state ? changingNamesIn(block.label, state) : [];
  const unlockedBy = [...new Set(names.flatMap((name) => state?.setBy.get(name) ?? []))];
  if (unlockedBy.length > 0) return { sentence: `Unlocks with ${orList(unlockedBy)}.`, unlockedBy };
  // A single plain name still reads as words; any longer condition is code, and says nothing here.
  const plain = /^[A-Za-z_$][\w$]*$/.test(block.label) && section.polarity === "positive";
  return { sentence: plain ? `Unlocks once ${words(block.label)}.` : "Unlocks later in the conversation.", unlockedBy };
}

function orList(names: readonly string[]): string {
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

/** `identityVerified` -> "identity verified". */
function words(name: string): string {
  return name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
}
