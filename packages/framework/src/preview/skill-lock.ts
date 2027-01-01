import { sectionWaits, type BlueprintNode, type BlueprintSection, type SkillBlueprint } from "./skill-blueprint.js";
import { changingNamesIn } from "./skill-state.js";

/**
 * Why a locked skill is locked: what has to happen first, in one short sentence, and the
 * tools that make it happen. Read from the source blueprints, so it covers branches that are
 * not rendered right now.
 */
export type SkillLock = {
  /** "Unlocks with verify_member." */
  sentence: string;
  /** The skill that holds the link; null when the agent module does. */
  from: string | null;
  /** Tools in `from` that unlock it, when the source shows which. */
  unlockedBy: readonly string[];
};

/** Every place that links to `path` and waits, the agent module first. */
export function skillLocks(
  path: string,
  blueprints: ReadonlyMap<string, SkillBlueprint>,
  agentBlueprint?: SkillBlueprint,
): SkillLock[] {
  const locks: SkillLock[] = [];
  const sources: [string | null, SkillBlueprint][] = [...blueprints];
  if (agentBlueprint) sources.unshift([null, agentBlueprint]);
  for (const [from, blueprint] of sources) {
    const walk = (nodes: readonly BlueprintNode[], within: [BlueprintNode, BlueprintSection] | null) => {
      for (const node of nodes) {
        if (node.kind === "skill" && node.to === path && within) {
          const lock = { from, ...reason(within[0], within[1], blueprint) };
          if (!locks.some((other) => other.sentence === lock.sentence)) locks.push(lock);
        }
        walk(node.children, within);
        // The innermost section that waits decides: it is what this link waits for, while
        // outer sections are what its whole area waits for.
        for (const section of node.sections ?? []) {
          walk(section.children, sectionWaits(node, section, blueprint.state) ? [node, section] : within);
        }
      }
    };
    walk(blueprint.nodes, null);
  }
  return locks;
}

function reason(
  block: BlueprintNode,
  section: BlueprintSection,
  { state }: SkillBlueprint,
): Pick<SkillLock, "sentence" | "unlockedBy"> {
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
