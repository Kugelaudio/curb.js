import { z } from "zod";
import type { AgentInfo } from "./info-store.js";

/**
 * A skill's declared call info (`meta.info`, a zod object keyed by info key): reading the keys it
 * declares (`useAgentInfo(meta)`) and checking them when the skill opens (`SKILL_INFO_MISSING`).
 * Only the declared keys are looked at: the store is one per call and also holds `client.*`,
 * `experiment.*` and whatever the host set, none of which a skill's schema may reject.
 */

/** The declared keys whose values fit their schema, parsed; a key that is absent, does not fit
 * or has a schema that cannot be checked here is left out. The result has no prototype, so a key
 * such as `constructor` reads `undefined` when it is absent. */
export function declaredInfo(schema: z.ZodObject, info: AgentInfo): Record<string, unknown> {
  const found: Record<string, unknown> = Object.create(null);
  for (const [key, field] of Object.entries(schema.shape)) {
    const checked = check(field as z.ZodType, ownValue(info, key));
    if (checked.kind === "fits" && checked.data !== undefined) found[key] = checked.data;
  }
  return found;
}

/** One declared key the call's info does not satisfy. */
export type SkillInfoProblem = { key: string; problem: string };

/** The required keys the call's info lacks, and the declared keys whose value does not fit. */
export function skillInfoProblems(schema: z.ZodObject, info: AgentInfo): SkillInfoProblem[] {
  return Object.entries(schema.shape).flatMap(([key, field]): SkillInfoProblem[] => {
    const value = ownValue(info, key);
    const checked = check(field as z.ZodType, value);
    if (checked.kind === "fits") return [];
    if (checked.kind === "async") return [{ key, problem: ASYNC_PROBLEM }];
    if (checked.kind === "threw") return [{ key, problem: "has a schema that threw while checking it" }];
    if (value === undefined) return [{ key, problem: "is missing" }];
    return [{ key, problem: `is ${kindOf(value)}, which does not fit its schema (${reason(checked.issue)})` }];
  });
}

const ASYNC_PROBLEM =
  "has an async refinement or transform, which meta.info cannot run: a skill's info is checked as it opens, synchronously; " +
  "check it in a tool instead";

/** The info's own value for a key: never one an object inherits, such as `constructor`. */
function ownValue(info: AgentInfo, key: string): unknown {
  return Object.hasOwn(info, key) ? info[key] : undefined;
}

type Checked =
  | { kind: "fits"; data: unknown }
  | { kind: "misfit"; issue: z.core.$ZodIssue | undefined }
  | { kind: "async" }
  | { kind: "threw" };

/** One declared key's schema run on its value. It runs the way `safeParseAsync` does, so an async
 * refinement or transform hands back its promise instead of zod's synchronous parser dropping it:
 * that promise is settled here, so a refinement that rejects (a failed lookup) never becomes an
 * unhandled rejection that ends the process, and the key is reported. A schema that throws by
 * itself is reported too: opening a skill never stops for either. */
function check(field: z.ZodType, value: unknown): Checked {
  try {
    const result = field._zod.run({ value, issues: [] }, { async: true });
    if (result instanceof Promise) {
      result.then(ignore, ignore);
      return { kind: "async" };
    }
    if (result.issues.length > 0) return { kind: "misfit", issue: result.issues[0] as z.core.$ZodIssue };
    return { kind: "fits", data: result.value };
  } catch {
    return { kind: "threw" };
  }
}

function ignore(): void {}

/** The line a skill that opened without its info is reported with. */
export function skillInfoMessage(path: string, problems: readonly SkillInfoProblem[]): string {
  const listed = problems.map(({ key, problem }) => `"${key}" ${problem}`).join("; ");
  return `The skill ${path} opened without the call info its meta.info requires: ${listed}.`;
}

/** The kind of a value, never the value: a real call logs this message, and call info may hold
 * what a caller said or a host's credentials. */
function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  const type = typeof value;
  if (type === "object") return "an object";
  return /^[aeiou]/.test(type) ? `an ${type}` : `a ${type}`;
}

/** Why a value failed, from the issue's code and expected type alone: an issue's message can
 * repeat the value it rejected. */
function reason(issue: z.core.$ZodIssue | undefined): string {
  if (!issue) return "invalid";
  if (issue.code === "invalid_type") return `expected ${issue.expected}`;
  return issue.code.replace(/_/g, " ");
}
