import type { StoreFlag } from "../agent-state.js";
import { holdsAtStart, startValue, StoreState, UNKNOWN, type Lookup } from "./start-value.js";

/**
 * Which names in a skill's source can change during a conversation, and which tools change
 * them. A link behind such a name waits for something to happen; a link behind a fact the
 * conversation starts with (`useAgentInfo(...)`, a constant) does not wait for anything.
 *
 * Static and best-effort, like the blueprint it belongs to: it follows local declarations in
 * one module. Of values it knows only what the conversation starts with (`start-value.ts`).
 */
export type SkillStateNames = {
  /** Names whose value can change while the conversation runs. */
  changing: ReadonlySet<string>;
  /** For a changing name, the tools whose code sets it. */
  setBy: ReadonlyMap<string, readonly string[]>;
  /** Whether a condition holds before anything happened; undefined when the source does not
   * show it. */
  holdsAtStart: (condition: string) => boolean | undefined;
  /** The same source read with what the shared stores hold now in place of their start. */
  withStore: (flags: StoreFlags) => SkillStateNames;
};

/** What the page knows of the shared stores' fields, by field name. */
export type StoreFlags = Readonly<Record<string, StoreFlag>>;

interface AstNode {
  type: string;
  [key: string]: unknown;
}

/** Hooks that read what the conversation started with. */
const FACT_HOOKS = new Set(["useAgentInfo", "useCall", "useCaller", "useVariant", "useClient", "useSession"]);

const HOOK = /^use[A-Z]/;
const COMPONENT = /^[A-Z]/;

export function readSkillState(ast: AstNode): SkillStateNames {
  /** Each local name with the names its initializer or body mentions. */
  const mentions = new Map<string, Set<string>>();
  const changing = new Set<string>();
  /** `setVerified` -> `verified`. */
  const setters = new Map<string, string>();
  const tools: { name: string; mentions: Set<string> }[] = [];
  /** Each local name with its declaration; null for one that is not declared once, or is given. */
  const declared = new Map<string, AstNode | null>();

  const addParams = (fn: AstNode) => {
    // What a component is given can change: whoever renders it may hold it as state.
    for (const param of (fn.params as AstNode[] | undefined) ?? []) {
      for (const name of boundNames(param)) {
        changing.add(name);
        declared.set(name, null);
      }
    }
  };

  visit(ast, (node) => {
    if (node.type === "VariableDeclarator" && isNode(node.id) && isNode(node.init)) {
      const names = boundNames(node.id);
      const used = mentionedNames(node.init);
      for (const name of names) {
        mentions.set(name, used);
        declared.set(name, declared.has(name) ? null : node);
      }
      const hook = hookOf(node.init);
      if (hook && !FACT_HOOKS.has(hook)) {
        for (const name of names) changing.add(name);
        if (node.id.type === "ArrayPattern" && names.length === 2) setters.set(names[1]!, names[0]!);
      }
      if (names.length === 1 && COMPONENT.test(names[0]!) && "params" in node.init) addParams(node.init);
    }
    if (node.type === "FunctionDeclaration" && isNode(node.id)) {
      const name = String(node.id.name);
      mentions.set(name, mentionedNames(node.body as AstNode));
      if (COMPONENT.test(name)) addParams(node);
    }
    if (node.type === "JSXElement") {
      const name = toolName(node);
      if (name) tools.push({ name, mentions: mentionedNames(node) });
    }
  });

  // A constant computed from a changing name changes with it.
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, used] of mentions) {
      if (changing.has(name) || COMPONENT.test(name) || !intersects(used, changing)) continue;
      changing.add(name);
      grew = true;
    }
  }

  const reachable = (start: Iterable<string>): Set<string> => {
    const seen = new Set<string>();
    const queue = [...start];
    while (queue.length > 0) {
      const name = queue.pop()!;
      if (seen.has(name)) continue;
      seen.add(name);
      queue.push(...(mentions.get(name) ?? []));
    }
    return seen;
  };
  const setByTool = tools.map((tool) => ({
    name: tool.name,
    sets: new Set([...reachable(tool.mentions)].flatMap((name) => setters.get(name) ?? [])),
  }));
  const setBy = new Map<string, string[]>();
  for (const name of changing) {
    const sources = reachable([name]);
    const by = setByTool.filter((tool) => intersects(tool.sets, sources)).map((tool) => tool.name);
    if (by.length > 0) setBy.set(name, [...new Set(by)]);
  }
  const withStore = (flags: StoreFlags): SkillStateNames => {
    const lookup = startValues(declared, flags);
    const known = new Map<string, boolean | undefined>();
    return {
      changing,
      setBy,
      holdsAtStart: (condition) => {
        if (!known.has(condition)) known.set(condition, holdsAtStart(condition, lookup));
        return known.get(condition);
      },
      withStore,
    };
  };
  return withStore({});
}

/** What each declared name is worth when the conversation starts. */
function startValues(declared: ReadonlyMap<string, AstNode | null>, flags: StoreFlags): Lookup {
  const values = new Map<string, unknown>();
  const lookup: Lookup = Object.assign((name: string): unknown => {
    if (values.has(name)) return values.get(name);
    values.set(name, UNKNOWN);
    const declaration = declared.get(name);
    if (declaration) values.set(name, declaredValue(declaration, name, lookup));
    return values.get(name);
  }, { store: new StoreState(flags) });
  return lookup;
}

function declaredValue({ id, init }: AstNode, name: string, lookup: Lookup): unknown {
  const pattern = id as AstNode;
  const value = startValue(init as AstNode, lookup);
  if (pattern.type === "Identifier") return value;
  if (pattern.type === "ArrayPattern") {
    const at = (pattern.elements as (AstNode | null)[]).findIndex(
      (element) => element?.type === "Identifier" && element.name === name,
    );
    return Array.isArray(value) && at >= 0 && at < value.length ? value[at] : UNKNOWN;
  }
  if (pattern.type !== "ObjectPattern" || !(value instanceof StoreState)) return UNKNOWN;
  const property = (pattern.properties as AstNode[]).find(
    (candidate) =>
      candidate.type === "ObjectProperty" &&
      !candidate.computed &&
      (candidate.value as AstNode).type === "Identifier" &&
      (candidate.value as AstNode).name === name,
  );
  return property ? value.field(String((property.key as AstNode).name)) : UNKNOWN;
}

/** The changing names a condition reads. Empty: the condition is settled from the start. */
export function changingNamesIn(condition: string, state: SkillStateNames): string[] {
  const names = withoutStrings(condition).match(/(?<![.\w$])[A-Za-z_$][\w$]*/g) ?? [];
  return [...new Set(names)].filter((name) => state.changing.has(name));
}

function withoutStrings(source: string): string {
  return source.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
}

function intersects(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  for (const name of left) if (right.has(name)) return true;
  return false;
}

function isNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

function childNodes(node: AstNode): AstNode[] {
  return Object.entries(node).flatMap(([key, value]) => {
    if (key === "loc" || key.endsWith("Comments")) return [];
    return Array.isArray(value) ? value.filter(isNode) : isNode(value) ? [value] : [];
  });
}

function visit(node: AstNode, see: (node: AstNode) => void): void {
  see(node);
  for (const child of childNodes(node)) visit(child, see);
}

/** The names a pattern binds: `a`, `{ a, b: c }`, `[a, setA]`, `{ a = 1 }`. */
function boundNames(pattern: AstNode): string[] {
  switch (pattern.type) {
    case "Identifier":
      return [String(pattern.name)];
    case "ObjectPattern":
      return (pattern.properties as AstNode[]).flatMap((property) =>
        boundNames((property.type === "RestElement" ? property.argument : property.value) as AstNode),
      );
    case "ArrayPattern":
      return (pattern.elements as (AstNode | null)[]).flatMap((element) => (element ? boundNames(element) : []));
    case "AssignmentPattern":
      return boundNames(pattern.left as AstNode);
    case "RestElement":
      return boundNames(pattern.argument as AstNode);
    default:
      return [];
  }
}

/** Every name an expression reads; property names after a dot do not count. */
function mentionedNames(node: AstNode): Set<string> {
  const names = new Set<string>();
  const walk = (current: AstNode) => {
    if (current.type === "Identifier") names.add(String(current.name));
    if (current.type === "JSXIdentifier") return;
    for (const [key, value] of Object.entries(current)) {
      if (key === "property" && !current.computed) continue;
      if (key === "key" && !current.computed) continue;
      if (key === "loc" || key.endsWith("Comments")) continue;
      for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) walk(child);
    }
  };
  walk(node);
  return names;
}

/** The hook an initializer calls, through `useX(...)[0]` and `useX(...).y`. */
function hookOf(init: AstNode): string | null {
  let node: AstNode = init;
  for (;;) {
    if (node.type === "CallExpression" && isNode(node.callee)) {
      if (node.callee.type === "Identifier") return HOOK.test(String(node.callee.name)) ? String(node.callee.name) : null;
      node = node.callee;
    } else if (/^(Optional)?MemberExpression$/.test(node.type) && isNode(node.object)) node = node.object;
    else if (/^TS(As|NonNull|Satisfies)Expression$/.test(node.type) && isNode(node.expression)) node = node.expression;
    else if (/^(Binary|Logical)Expression$/.test(node.type) && isNode(node.left)) node = node.left;
    else return null;
  }
}

/** The literal name of a `<Tool name="...">`. */
function toolName(element: AstNode): string | null {
  const opening = element.openingElement as AstNode;
  if ((opening.name as AstNode).name !== "Tool") return null;
  for (const attribute of opening.attributes as AstNode[]) {
    if (attribute.type !== "JSXAttribute" || (attribute.name as AstNode).name !== "name") continue;
    const value = attribute.value as AstNode | null;
    if (value?.type === "StringLiteral") return String(value.value);
  }
  return null;
}
