import { joinProse, textContent } from "../semantic-node.js";
import type { SemanticNode } from "../types.js";

const PROSE = new Set(["agent-text-node", "agent-instruction", "agent-text"]);

/**
 * Split what a step holds into the words its line says and everything that has to compile as
 * content of its own: tools, forms, documents, skill links, other blocks. A link written inside
 * the prose is in both: its label belongs to the sentence, and the skill has to be reachable.
 * `loose` says whether the label of a link beside the prose also belongs to the sentence.
 */
export function splitProse(
  nodes: readonly SemanticNode[],
  { loose = false }: { loose?: boolean } = {},
): { text: string; other: SemanticNode[] } {
  const said = nodes.filter((node) => PROSE.has(node.type) || (loose && node.type === "agent-skill"));
  return {
    text: joinProse(said.map(textContent)),
    other: nodes.flatMap((node) => (PROSE.has(node.type) ? linksIn(node) : [node])),
  };
}

function linksIn(node: SemanticNode): SemanticNode[] {
  return node.children.flatMap((child) => (child.type === "agent-skill" ? [child] : linksIn(child)));
}
