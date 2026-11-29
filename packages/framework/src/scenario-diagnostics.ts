/**
 * What `curb check` finds in the project's scenarios (`*.scenario.ts`) before any of them runs:
 *
 * - SCENARIO_UNKNOWN_SKILL: `start.skills`, `opened()` or `notOpened()` names no skill of the agent.
 * - SCENARIO_UNKNOWN_TOOL: a fake, `called()`, `notCalled()` or `calledInOrder()` names no tool of
 *   the agent.
 * - SCENARIO_INFO_MISSING: `start.info` lacks a key a skill of `start.skills` requires in its
 *   `meta.info` (or gives one that does not fit).
 *
 * A name is read in two ways. The scenario's values: `start`, `fakes`, and what `expect` asks
 * when it is called once with helpers that only note what they are given (no model, no
 * conversation; an `expect` that throws on the empty transcript keeps what it asked before). And
 * the scenario's own text: every `called("...")`, `opened("...")`, `fake("...")` and the like of
 * Curb's written with a literal name in its `expect`, `expectRuns` or `fakes`, so a check behind
 * a condition, or in `expectRuns`, is read too.
 *
 * An MCP tool (`<server>__<tool>`) of a server the agent declares is checked against
 * `mcp.tools.json` when the file lists that server, and is otherwise taken as written: its tools
 * are known only once it connects.
 */

import { parse } from "@babel/parser";
import { HANDOFF_TOOL_NAMES } from "./blocks/handoff/trigger.js";
import { AUTHORING_DIAGNOSTIC_CODES, mergeAuthoringDiagnostics, type AuthoringDiagnostic } from "./authoring.js";
import { experimentInfo } from "./experiments.js";
import { closestName } from "./instruction-tool-diagnostics.js";
import type { AgentRoute } from "./routing.js";
import { clientInfo } from "./server/protocol.js";
import { skillInfoProblems } from "./skill-info.js";
import {
  fakesByName,
  skillPathOf,
  toolName,
  type Scenario,
  type ScenarioCheck,
  type ScenarioExpectContext,
  type ScenarioSkill,
  type ScenarioTool,
} from "./testing/scenario.js";
import { END_CALL_TOOL_NAME, SKIP_TURN_TOOL_NAME } from "./types.js";

const FRAMEWORK_TOOLS = ["read_skill", SKIP_TURN_TOOL_NAME, END_CALL_TOOL_NAME];

/** How long a scenario's `expect` may take when it is called to read what it asks. */
const EXPECT_PROBE_MS = 2_000;

export type CheckedScenario = {
  /** Its file, relative to the project root. */
  file: string;
  name: string;
  scenario: Scenario;
  /** The file's text. */
  source?: string;
  /** What the file exports it as, `"default"` or a name: its checks are read in the text from there. */
  exportName?: string;
  /** The variants of the agent's experiments each run of it gets, as `curb test` resolves them
   * (`runVariants`): their `experiment.*` info is on the call before a skill opens. */
  runVariants?: ReadonlyArray<Readonly<Record<string, string>>>;
};

export type ScenarioDiagnosticsOptions = {
  agentId: string;
  routes: readonly AgentRoute[];
  /** Every tool name of the agent, in any skill. */
  tools: readonly string[];
  /** The MCP servers the agent declares or renders, by id. */
  mcpServers: readonly string[];
  /** The tool names the project's source files write (`writtenToolNames`), for tools rendered
   * only once something happened in the call. */
  writtenTools?: readonly string[];
  /** The tools `mcp.tools.json` lists, by server id, or null when the project has no such file. */
  mcpTools: Readonly<Record<string, readonly string[]>> | null;
  scenarios: readonly CheckedScenario[];
};

type Reference = { kind: "tool" | "skill"; via: string; name: string; skill?: ScenarioSkill; line?: number };

const TOOL_HELPERS = new Set(["called", "notCalled", "calledInOrder", "fake"]);
const SKILL_HELPERS = new Set(["opened", "notOpened"]);

export async function diagnoseScenarios(options: ScenarioDiagnosticsOptions): Promise<AuthoringDiagnostic[]> {
  const diagnostics: AuthoringDiagnostic[] = [];
  for (const checked of options.scenarios) diagnostics.push(...(await diagnoseScenario(options, checked)));
  return mergeAuthoringDiagnostics(diagnostics);
}

async function diagnoseScenario(options: ScenarioDiagnosticsOptions, checked: CheckedScenario): Promise<AuthoringDiagnostic[]> {
  const { scenario, file, name, source } = checked;
  const paths = options.routes.map((route) => route.path);
  const tools = new Set([...FRAMEWORK_TOOLS, ...options.tools, ...(options.writtenTools ?? [])]);
  const declaredTools = [...new Set(options.tools)].sort();
  const diagnostics: AuthoringDiagnostic[] = [];
  const at = (line: number | undefined) => ({
    agentId: options.agentId,
    source: file,
    component: `scenario ${JSON.stringify(name)}`,
    ...(line === undefined ? {} : { line }),
  });

  const references: Reference[] = [];
  (scenario.start?.skills ?? []).forEach((skill, index) => {
    references.push({ kind: "skill", via: `start.skills[${index}]`, name: typeof skill === "string" ? skill : "", skill });
  });
  if (scenario.fakes !== undefined) {
    for (const tool of Object.keys(fakesByName(scenario.fakes))) references.push({ kind: "tool", via: "fakes", name: tool });
  }
  if (typeof scenario.expect === "function") references.push(...(await probeExpect(scenario.expect)));
  const literal = source && checked.exportName !== undefined ? literalReferences(source, checked.exportName) : [];
  references.push(...literal);
  const keyOf = (reference: Reference) =>
    `${reference.kind}|${reference.via.replace(/\[\d+\]$/, "")}|${reference.name || reference.via}`;
  // A reference the probe recorded has no line; the same one written in the file has.
  const lines = new Map<string, number>();
  for (const reference of literal) if (reference.line !== undefined && !lines.has(keyOf(reference))) lines.set(keyOf(reference), reference.line);

  const reported = new Set<string>();
  for (const found of references) {
    const key = keyOf(found);
    const line = found.line ?? lines.get(key);
    const reference = line === undefined ? found : { ...found, line };
    if (reported.has(key)) continue;
    if (reference.kind === "tool") {
      if (tools.has(reference.name) || mcpUnchecked(reference.name, options)) continue;
      reported.add(key);
      const closest = closestName(reference.name, declaredTools);
      diagnostics.push({
        code: AUTHORING_DIAGNOSTIC_CODES.scenarioUnknownTool,
        severity: "error",
        message:
          reference.via === "fakes"
            ? `Scenario "${name}" fakes "${reference.name}", but no tool of the agent is named that, so the fake never stands in for a call.`
            : `Scenario "${name}" checks ${reference.via} with "${reference.name}", but no tool of the agent is named that, so the check can never mean what it says.`,
        location: at(reference.line ?? lineOfName(source, reference.name)),
        fix:
          (closest
            ? `Write "${closest}" if that is the tool it means. `
            : declaredTools.length > 0
              ? `Name one of the agent's tools: ${declaredTools.map((tool) => `"${tool}"`).join(", ")}. `
              : "The agent has no tool of its own: add the tool, or remove the reference. ") +
          'Importing the tool\'s defineTool value (import { lookupOrder } from "./tools.js") and naming that lets TypeScript check it.',
      });
      continue;
    }
    const resolved = resolveSkill(reference, paths);
    if (resolved.path !== undefined && paths.includes(resolved.path)) continue;
    reported.add(key);
    diagnostics.push({
      code: AUTHORING_DIAGNOSTIC_CODES.scenarioUnknownSkill,
      severity: "error",
      message: `Scenario "${name}" names ${resolved.label} in ${reference.via}, but ${resolved.problem}.`,
      location: at(reference.line ?? (reference.name ? lineOfName(source, reference.name) : undefined)),
      fix:
        (paths.length > 0
          ? `Name one of the agent's skills: ${paths.map((path) => `"${path}"`).join(", ")}. `
          : "The agent has no skill: add one under src/agent/, or remove the reference. ") +
        'Importing the skill module from the agent\'s own skill.tsx (import * as Billing from "./billing/skill.js") lets TypeScript check the path.',
    });
  }

  diagnostics.push(...infoDiagnostics(options, checked, at));
  return diagnostics;
}

/** SCENARIO_INFO_MISSING for each skill of `start.skills` whose `meta.info` the call's info at
 * the start does not satisfy on some run: `start.info`, with the scenario's `client.*` and the
 * `experiment.*` of the variants that run gets (pinned, forced by the page info, or drawn). */
function infoDiagnostics(
  options: ScenarioDiagnosticsOptions,
  { scenario, name, source, runVariants }: CheckedScenario,
  at: (line: number | undefined) => AuthoringDiagnostic["location"],
): AuthoringDiagnostic[] {
  const skills = scenario.start?.skills ?? [];
  if (skills.length === 0) return [];
  const variantsOfRuns: ReadonlyArray<Readonly<Record<string, string>>> =
    runVariants && runVariants.length > 0 ? runVariants : [typeof scenario.experiments === "object" ? scenario.experiments : {}];
  const infoOfRuns = variantsOfRuns.map((variants) => ({
    ...clientInfo(scenario.client ?? {}),
    ...experimentInfo(variants),
    ...(scenario.start?.info ?? {}),
  }));
  const diagnostics: AuthoringDiagnostic[] = [];
  for (const skill of skills) {
    const path = resolveSkill({ kind: "skill", via: "start.skills", name: typeof skill === "string" ? skill : "", skill }, []).path;
    const schema = options.routes.find((route) => route.path === path)?.meta?.info;
    if (!path || !schema) continue;
    // Each problem once, from the first run that has it.
    const problems = new Map<string, { key: string; problem: string }>();
    for (const info of infoOfRuns) {
      for (const problem of skillInfoProblems(schema, info)) {
        const key = `${problem.key}|${problem.problem}`;
        if (!problems.has(key)) problems.set(key, problem);
      }
    }
    if (problems.size === 0) continue;
    const listed = [...problems.values()].map(({ key, problem }) => `"${key}" ${problem}`).join("; ");
    const missing = [...new Set([...problems.values()].filter((problem) => problem.problem === "is missing").map((problem) => `"${problem.key}"`))];
    const some = infoOfRuns.length > 1 ? " on some of its runs" : "";
    diagnostics.push({
      code: AUTHORING_DIAGNOSTIC_CODES.scenarioInfoMissing,
      severity: "error",
      message: `Scenario "${name}" starts in skill ${path}, whose meta.info requires call info that start.info does not give${some}: ${listed}. The run fails before turn 1.`,
      location: at(lineOfName(source, "info") ?? lineOfName(source, "start")),
      fix:
        missing.length > 0
          ? `Add ${missing.join(", ")} to start.info, e.g. start: { skills: [...], info: { ${missing.map((key) => `${key}: ...`).join(", ")} } }, with values that fit the skill's meta.info.`
          : "Give each key a value that fits the skill's meta.info.",
    });
  }
  return diagnostics;
}

/** Whether `tool` is an MCP tool this check cannot know: of a server the agent has, which
 * `mcp.tools.json` does not list. */
function mcpUnchecked(tool: string, options: ScenarioDiagnosticsOptions): boolean {
  const at = tool.indexOf("__");
  if (at <= 0) return false;
  const server = tool.slice(0, at);
  // An own entry only: a server id such as "constructor" must not find Object's.
  const listed = options.mcpTools && Object.hasOwn(options.mcpTools, server) ? options.mcpTools[server] : undefined;
  if (!options.mcpServers.includes(server) && listed === undefined) return false;
  return listed === undefined ? true : listed.includes(tool.slice(at + 2));
}

/** The route path a skill reference means, or why it means none. */
function resolveSkill(
  reference: Reference,
  paths: readonly string[],
): { path?: string; label: string; problem: string } {
  const skill = reference.skill ?? reference.name;
  if (typeof skill === "string") {
    return { path: skill, label: `the skill "${skill}"`, problem: paths.length > 0 ? "the agent has no skill at that path" : "the agent has no skill" };
  }
  const title = typeof skill === "object" && skill?.meta?.title ? ` "${skill.meta.title}"` : "";
  try {
    return { path: skillPathOf(skill), label: `the skill module${title}`, problem: "the agent has no skill at its path" };
  } catch {
    return { label: `the skill module${title}`, problem: "no skill.tsx under src/agent/ exports its component" };
  }
}

/**
 * Call `expect` once with helpers that note the tools and skills they are given and pass. The
 * conversation is empty: an `expect` that reads it may throw or ask less, and keeps what it
 * asked so far.
 */
async function probeExpect(expect: NonNullable<Scenario["expect"]>): Promise<Reference[]> {
  const found: Reference[] = [];
  const pass = (name: string): ScenarioCheck => ({ name, pass: true });
  const tool = (via: string) => (value: unknown) => {
    const name = typeof value === "string" ? value : isTool(value) ? toolName(value) : undefined;
    if (name !== undefined) found.push({ kind: "tool", via, name });
  };
  const skill = (via: string) => (value: unknown) => {
    if (typeof value === "string") found.push({ kind: "skill", via, name: value, skill: value });
    else if (value && typeof value === "object" && typeof (value as { default?: unknown }).default === "function") {
      found.push({ kind: "skill", via, name: "", skill: value as ScenarioSkill });
    }
  };
  const context: ScenarioExpectContext = {
    transcript: [],
    context: [],
    transcriptText: "",
    called: (value) => (tool("called()")(value), pass("called")),
    notCalled: (value) => (tool("notCalled()")(value), pass("notCalled")),
    calledInOrder: (...calls) => {
      for (const call of calls) tool("calledInOrder()")(Array.isArray(call) ? call[0] : call);
      return pass("calledInOrder");
    },
    opened: (value) => (skill("opened()")(value), pass("opened")),
    notOpened: (value) => (value === undefined ? undefined : skill("notOpened()")(value), pass("notOpened")),
    state: <T,>() => ({}) as T,
    stateMatches: () => pass("stateMatches"),
    said: () => pass("said"),
    endedCall: () => pass("endedCall"),
    check: (name) => pass(name),
    note: (check) => check,
    ask: async (question) => pass(question),
    model: async () => "",
  };
  try {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.resolve().then(() => expect(context)),
      new Promise((resolve) => {
        timer = setTimeout(resolve, EXPECT_PROBE_MS);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  } catch {
    // KEEP-JUSTIFIED: an expect written for a real conversation may throw on an empty one; what
    // it asked before it threw is still read, and the rest comes from the file's text.
  }
  return found;
}

const isTool = (value: unknown): value is ScenarioTool =>
  typeof value === "object" && value !== null && typeof (value as { name?: unknown }).name === "string";

/** The modules a scenario file imports Curb's test helpers from. */
const TESTING_MODULES = new Set(["curb/testing", "curb.js/testing"]);
/** The array methods whose callback gets one run of `expectRuns`'s runs. */
const RUN_CALLBACKS = new Set(["every", "some", "filter", "find", "findLast", "map", "flatMap", "forEach", "reduce"]);

type Scope = {
  /** Identifiers that are a check context: `expect`'s parameter, one run of `expectRuns`. */
  receivers: ReadonlySet<string>;
  /** `expectRuns`'s runs. */
  runs: ReadonlySet<string>;
  /** Identifiers bound to a check helper, by local name: `({ called }) =>`, `import { fake }`. */
  helpers: ReadonlyMap<string, string>;
};

/**
 * Each tool or skill a Curb helper is given as a literal name in the scenario the file exports
 * as `exportName`: in its `expect` (`called("book_slot")`, `({ opened }) => opened("/billing")`),
 * its `expectRuns` (`runs.every((run) => run.called("book_slot").pass)`) and its `fakes`
 * (`fake("book_slot", ...)`, with `fake` from "curb/testing"). A helper of the file's own, a call on
 * anything else, and another scenario's checks are not read. A scenario the file builds in a way
 * this does not follow (a function of the file's own) gives none: what its `expect` asks is
 * still read by calling it.
 */
function literalReferences(source: string, exportName: string): Reference[] {
  let ast: AstNode;
  try {
    ast = parse(source, { sourceType: "module", plugins: ["typescript", "jsx"], errorRecovery: true }) as unknown as AstNode;
  } catch {
    // KEEP-JUSTIFIED: a file that does not parse did not load either; curb test reports it.
    return [];
  }
  const body = ((ast.program as AstNode).body as AstNode[]) ?? [];
  const imported = new Map<string, string>();
  for (const statement of body) {
    if (statement.type !== "ImportDeclaration" || !TESTING_MODULES.has((statement.source as AstNode).value as string)) continue;
    for (const specifier of (statement.specifiers as AstNode[]) ?? []) {
      if (specifier.type !== "ImportSpecifier") continue;
      const importedName = keyName(specifier.imported as AstNode);
      if (importedName) imported.set((specifier.local as AstNode).name as string, importedName);
    }
  }
  const definition = scenarioObject(body, exportName, imported);
  if (!definition) return [];

  const found: Reference[] = [];
  const fakeHelpers = new Map([...imported].filter(([, name]) => name === "fake"));
  const none: Scope = { receivers: new Set(), runs: new Set(), helpers: new Map() };
  for (const property of (definition.properties as AstNode[]) ?? []) {
    const key = keyName(property.key as AstNode);
    const value = property.type === "ObjectMethod" ? property : (property.value as AstNode | undefined);
    if (!value) continue;
    if (key === "fakes") visitScoped(value, { ...none, helpers: fakeHelpers }, found);
    if ((key === "expect" || key === "expectRuns") && isFunction(value)) {
      const [first] = (value.params as AstNode[]) ?? [];
      const scope: Scope =
        key === "expectRuns"
          ? { ...none, runs: new Set(first?.type === "Identifier" ? [first.name as string] : []) }
          : first?.type === "Identifier"
            ? { ...none, receivers: new Set([first.name as string]) }
            : { ...none, helpers: destructuredHelpers(first) };
      visitScoped(value.body as AstNode, scope, found);
    }
  }
  return found;
}

/** The object literal of the scenario exported as `exportName`: `export default scenario({ ... })`,
 * `export const refund = scenario({ ... })`, or one of those through a `const` and `export { }`. */
function scenarioObject(body: readonly AstNode[], exportName: string, imported: ReadonlyMap<string, string>): AstNode | undefined {
  const consts = new Map<string, AstNode>();
  for (const statement of body) {
    const declaration = statement.type === "ExportNamedDeclaration" ? (statement.declaration as AstNode | null) : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const declarator of declaration.declarations as AstNode[]) {
      const id = declarator.id as AstNode;
      if (id.type === "Identifier" && declarator.init) consts.set(id.name as string, declarator.init as AstNode);
    }
  }
  const objectOf = (node: AstNode | undefined, depth = 0): AstNode | undefined => {
    if (!node || depth > 4) return undefined;
    if (node.type === "TSSatisfiesExpression" || node.type === "TSAsExpression" || node.type === "ParenthesizedExpression") {
      return objectOf(node.expression as AstNode, depth + 1);
    }
    if (node.type === "Identifier") return objectOf(consts.get(node.name as string), depth + 1);
    if (node.type === "CallExpression") {
      const callee = node.callee as AstNode;
      if (callee.type !== "Identifier" || imported.get(callee.name as string) !== "scenario") return undefined;
      const [argument] = node.arguments as AstNode[];
      return argument?.type === "ObjectExpression" ? argument : undefined;
    }
    return node.type === "ObjectExpression" ? node : undefined;
  };
  for (const statement of body) {
    if (statement.type === "ExportDefaultDeclaration" && exportName === "default") return objectOf(statement.declaration as AstNode);
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration as AstNode | null;
    if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations as AstNode[]) {
        const id = declarator.id as AstNode;
        if (id.type === "Identifier" && id.name === exportName) return objectOf(declarator.init as AstNode);
      }
    }
    if (statement.source) continue;
    for (const specifier of (statement.specifiers as AstNode[]) ?? []) {
      if (keyName(specifier.exported as AstNode) === exportName) return objectOf(specifier.local as AstNode);
    }
  }
  return undefined;
}

/** The helpers a destructured `expect` parameter binds, by local name: `{ called, opened: o }`. */
function destructuredHelpers(pattern: AstNode | undefined): Map<string, string> {
  const helpers = new Map<string, string>();
  const target = pattern?.type === "AssignmentPattern" ? (pattern.left as AstNode) : pattern;
  if (target?.type !== "ObjectPattern") return helpers;
  for (const property of target.properties as AstNode[]) {
    if (property.type !== "ObjectProperty") continue;
    const key = keyName(property.key as AstNode);
    let local = property.value as AstNode;
    if (local.type === "AssignmentPattern") local = local.left as AstNode;
    if (key && local.type === "Identifier") helpers.set(local.name as string, key);
  }
  return helpers;
}

const isFunction = (node: AstNode | undefined) =>
  node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression" || node?.type === "ObjectMethod";

/** Every identifier a parameter list binds. */
function boundNames(node: AstNode | undefined, names: Set<string> = new Set()): Set<string> {
  if (!node) return names;
  if (node.type === "Identifier") names.add(node.name as string);
  else if (node.type === "AssignmentPattern") boundNames(node.left as AstNode, names);
  else if (node.type === "RestElement") boundNames(node.argument as AstNode, names);
  else if (node.type === "ArrayPattern") for (const element of (node.elements as AstNode[]) ?? []) boundNames(element ?? undefined, names);
  else if (node.type === "ObjectPattern") {
    for (const property of node.properties as AstNode[]) boundNames((property.type === "RestElement" ? property : property.value) as AstNode, names);
  } else if (node.type === "TSParameterProperty") boundNames(node.parameter as AstNode, names);
  return names;
}

const without = <T,>(items: ReadonlySet<T> | ReadonlyMap<T, unknown>, names: ReadonlySet<T>) => [...items.keys()].filter((name) => !names.has(name));

/** `scope` with what a nested function's parameters rebind taken out. */
function shadowed(scope: Scope, params: readonly AstNode[]): Scope {
  const names = new Set<string>();
  for (const param of params) boundNames(param, names);
  if (names.size === 0) return scope;
  return {
    receivers: new Set(without(scope.receivers, names)),
    runs: new Set(without(scope.runs, names)),
    helpers: new Map([...scope.helpers].filter(([name]) => !names.has(name))),
  };
}

/** The helper a call is to, when it is one of the scope's: `called(...)`, `context.called(...)`,
 * `run.called(...)` or `runs[0].called(...)`. */
function scopedHelper(callee: AstNode, scope: Scope): string | undefined {
  if (callee.type === "Identifier") return scope.helpers.get(callee.name as string);
  if (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression") return undefined;
  if (callee.computed) return undefined;
  const object = unwrapped(callee.object as AstNode);
  const isReceiver =
    (object.type === "Identifier" && scope.receivers.has(object.name as string)) ||
    ((object.type === "MemberExpression" || object.type === "OptionalMemberExpression") &&
      object.computed === true &&
      unwrapped(object.object as AstNode).type === "Identifier" &&
      scope.runs.has(unwrapped(object.object as AstNode).name as string));
  return isReceiver ? keyName(callee.property as AstNode) : undefined;
}

/** The binding patterns `node` declares for its own scope: a block's (or a switch's, or a
 * program's) `const`, `let`, `var`, `function` and `class`, a `for` head's declaration, a
 * `catch` clause's parameter. */
function blockBindings(node: AstNode): AstNode[] {
  const ofStatements = (statements: readonly AstNode[]) =>
    statements.flatMap((statement) => {
      if (statement.type === "VariableDeclaration") return (statement.declarations as AstNode[]).map((declarator) => declarator.id as AstNode);
      if ((statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") && statement.id) return [statement.id as AstNode];
      return [];
    });
  switch (node.type) {
    case "BlockStatement":
    case "StaticBlock":
    case "Program":
      return ofStatements((node.body as AstNode[]) ?? []);
    case "SwitchStatement":
      return ofStatements(((node.cases as AstNode[]) ?? []).flatMap((switchCase) => (switchCase.consequent as AstNode[]) ?? []));
    case "ForStatement":
      return node.init ? ofStatements([node.init as AstNode]) : [];
    case "ForInStatement":
      return ofStatements([node.left as AstNode]);
    case "CatchClause":
      return node.param ? [node.param as AstNode] : [];
    default:
      return [];
  }
}

/** `node` without TypeScript's `!`, `as` and `satisfies` and parentheses around it. */
function unwrapped(node: AstNode): AstNode {
  let current = node;
  while (["TSNonNullExpression", "TSAsExpression", "TSSatisfiesExpression", "ParenthesizedExpression"].includes(current.type)) current = current.expression as AstNode;
  return current;
}

/** Note each literal name a helper of `scope` is given under `node`. */
function visitScoped(node: unknown, scope: Scope, found: Reference[]): void {
  if (Array.isArray(node)) {
    for (const child of node) visitScoped(child, scope, found);
    return;
  }
  if (!node || typeof node !== "object" || typeof (node as AstNode).type !== "string") return;
  const current = node as AstNode;
  // A name a block declares (`{ const called = mine; called("x"); }`) is the block's own from
  // its first line, as `let` and `const` are; a `var` is taken as the block's too, which only
  // reads less.
  const declared = blockBindings(current);
  if (declared.length > 0) scope = shadowed(scope, declared);
  if (isFunction(current) || current.type === "FunctionDeclaration") {
    const inner = shadowed(scope, (current.params as AstNode[]) ?? []);
    visitScoped(current.body, inner, found);
    return;
  }
  if (current.type === "ForOfStatement") {
    // `for (const run of runs)`: each is one run.
    const right = current.right as AstNode;
    const left = current.left as AstNode;
    const declared = left.type === "VariableDeclaration" ? ((left.declarations as AstNode[])[0]?.id as AstNode | undefined) : left;
    const inner =
      right.type === "Identifier" && scope.runs.has(right.name as string) && declared?.type === "Identifier"
        ? { ...scope, receivers: new Set([...scope.receivers, declared.name as string]) }
        : declared
          ? shadowed(scope, [declared])
          : scope;
    visitScoped(right, scope, found);
    visitScoped(current.body, inner, found);
    return;
  }
  if (current.type === "CallExpression" || current.type === "OptionalCallExpression") {
    const callee = current.callee as AstNode;
    const args = (current.arguments as AstNode[]) ?? [];
    const helper = scopedHelper(callee, scope);
    if (helper) noteLiteral(helper, args, found);
    // `runs.every((run) => run.called(...))`: the callback's first parameter is one run.
    const method = callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression" ? callee : undefined;
    const object = method ? unwrapped(method.object as AstNode) : undefined;
    const methodName = method && !method.computed ? keyName(method.property as AstNode) : undefined;
    if (object?.type === "Identifier" && scope.runs.has(object.name as string) && methodName && RUN_CALLBACKS.has(methodName)) {
      visitScoped(callee, scope, found);
      for (const arg of args) {
        if (!isFunction(arg)) {
          visitScoped(arg, scope, found);
          continue;
        }
        const params = (arg.params as AstNode[]) ?? [];
        // reduce's run is its second parameter.
        const runParam = methodName === "reduce" ? params[1] : params[0];
        const inner = shadowed(scope, params);
        visitScoped(arg.body, runParam?.type === "Identifier" ? { ...inner, receivers: new Set([...inner.receivers, runParam.name as string]) } : inner, found);
      }
      return;
    }
  }
  for (const [key, value] of Object.entries(current)) {
    if (key === "loc" || key === "start" || key === "end" || key === "extra") continue;
    if (value && typeof value === "object") visitScoped(value, scope, found);
  }
}

/** The literal tool or skill names one helper call is given. */
function noteLiteral(helper: string, args: readonly AstNode[], found: Reference[]): void {
  const line = (arg: AstNode) => (arg.loc as { start: { line: number } } | undefined)?.start.line;
  if (SKILL_HELPERS.has(helper)) {
    const name = literalString(args[0]);
    if (name !== undefined && name.startsWith("/")) found.push({ kind: "skill", via: `${helper}()`, name, skill: name, line: line(args[0]!) });
    return;
  }
  if (!TOOL_HELPERS.has(helper)) return;
  const via = helper === "fake" ? "fakes" : `${helper}()`;
  const names = helper === "calledInOrder" ? args.map((arg) => (arg.type === "ArrayExpression" ? (arg.elements as AstNode[])[0] : arg)) : [args[0]];
  for (const arg of names) {
    const name = literalString(arg);
    if (name !== undefined && name.trim() !== "") found.push({ kind: "tool", via, name, line: line(arg!) });
  }
}

function literalString(node: AstNode | undefined): string | undefined {
  if (node?.type === "StringLiteral" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && Array.isArray(node.expressions) && node.expressions.length === 0) {
    const quasis = node.quasis as AstNode[];
    return (quasis[0]?.value as { cooked?: string } | undefined)?.cooked ?? undefined;
  }
  return undefined;
}

function keyName(node: AstNode | undefined): string | undefined {
  return node?.type === "Identifier" ? (node.name as string) : node?.type === "StringLiteral" ? (node.value as string) : undefined;
}

/**
 * The tool names written in one of the project's own source files: each string given to a `name`
 * or `...Name` prop or key (`<Tool name="x">`, `defineTool({ name: "x" })`, `callbackName="x"`),
 * and the default names of a `<Handoff>` that does not set them. A tool that is rendered only
 * after something happened in the call is missing from the render `curb check` makes, and named
 * here. The list is generous on purpose: a name in it is never reported.
 */
export function writtenToolNames(source: string): string[] {
  let ast: unknown;
  try {
    ast = parse(source, { sourceType: "module", plugins: ["typescript", "jsx"], errorRecovery: true });
  } catch {
    // KEEP-JUSTIFIED: a file that does not parse names nothing; the type check reports it.
    return [];
  }
  const names = new Set<string>();
  const isNameKey = (key: string | undefined) => key !== undefined && (key === "name" || /^[a-z][A-Za-z]*Name$/.test(key));
  const keyOf = (node: AstNode | undefined): string | undefined =>
    node?.type === "Identifier" || node?.type === "JSXIdentifier" ? (node.name as string) : node?.type === "StringLiteral" ? (node.value as string) : undefined;
  const stringOf = (node: AstNode | undefined): string | undefined => {
    const value = node?.type === "JSXExpressionContainer" ? (node.expression as AstNode) : node;
    return value?.type === "StringLiteral" ? (value.value as string) : undefined;
  };
  walk(ast, (node) => {
    if (node.type === "JSXAttribute" || node.type === "ObjectProperty") {
      const key = keyOf((node.type === "JSXAttribute" ? node.name : node.key) as AstNode);
      const value = stringOf(node.value as AstNode);
      if (isNameKey(key) && value) names.add(value);
    }
    if (node.type === "JSXOpeningElement" && keyOf(node.name as AstNode) === "Handoff") {
      const given = new Set(((node.attributes as AstNode[]) ?? []).map((attribute) => keyOf(attribute.name as AstNode)));
      for (const [prop, name] of Object.entries(HANDOFF_TOOL_NAMES)) if (!given.has(prop)) names.add(name);
    }
  });
  return [...names];
}

type AstNode = { type: string; [key: string]: unknown };

function walk(node: unknown, visit: (node: AstNode) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (!node || typeof node !== "object" || typeof (node as AstNode).type !== "string") return;
  visit(node as AstNode);
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key === "start" || key === "end" || key === "extra") continue;
    if (value && typeof value === "object") walk(value, visit);
  }
}

/** The 1-based line of the first whole-word occurrence of `name` in `source`. */
function lineOfName(source: string | undefined, name: string): number | undefined {
  if (!source || !name) return undefined;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(String.raw`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`);
  const index = source.split("\n").findIndex((line) => pattern.test(line));
  return index < 0 ? undefined : index + 1;
}
