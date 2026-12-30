/**
 * `<Agent waitingLine>`: whether a call says a short line while a reply takes long, and when.
 *
 * Browser-safe: reads the rendered tree only.
 */

import { AgentAuthoringError, AUTHORING_DIAGNOSTIC_CODES } from "./authoring.js";
import type { SemanticNode } from "./types.js";

/** Times in milliseconds. */
export type WaitingLineTimes = {
  /** Silence after the caller's last word before the first line. */
  afterMs: number;
  /** Silence after a line, or after part of a reply, before the next line. */
  againAfterMs: number;
};

const DEFAULTS: WaitingLineTimes = { afterMs: 1500, againAfterMs: 4000 };
/** Below this the line would talk into ordinary pauses of a reply. */
const SHORTEST_MS = 500;

/** The times `<Agent waitingLine>` asks for, or null when it is off, which is the default. */
export function waitingLineFromTree(root: SemanticNode | null): WaitingLineTimes | null {
  const site = (node: SemanticNode): SemanticNode | undefined =>
    node.type === "agent-site" ? node : node.children.map(site).find(Boolean);
  const value = root ? site(root)?.props.waitingLine : undefined;
  if (value === undefined || value === false) return null;
  if (value === true) return { ...DEFAULTS };
  const fail = (why: string): never => {
    throw new AgentAuthoringError({
      code: AUTHORING_DIAGNOSTIC_CODES.invalidProp,
      severity: "error",
      message: `<Agent> got waitingLine=${JSON.stringify(value)}: ${why}`,
      location: { component: "Agent" },
      fix: "Pass waitingLine to turn it on, or waitingLine={{ afterMs: 1500, againAfterMs: 4000 }} with times in milliseconds.",
    });
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("it must be true, false or an object");
  const times = { ...DEFAULTS };
  for (const [name, ms] of Object.entries(value as Record<string, unknown>)) {
    if (name !== "afterMs" && name !== "againAfterMs") fail(`it has no "${name}"`);
    if (ms === undefined) continue;
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < SHORTEST_MS) fail(`${name} must be a number of at least ${SHORTEST_MS}`);
    times[name as keyof WaitingLineTimes] = ms as number;
  }
  return times;
}
