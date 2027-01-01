import { parseExpression } from "@babel/parser";
import type { StoreFlag } from "../agent-state.js";

/**
 * What an expression in a skill's source is worth when the conversation starts, as far as the
 * source shows it. Nothing from the agent runs: literals, `useState` start values and the
 * operators between them are read, everything else is unknown.
 */

/** Not known from the source. */
export const UNKNOWN = Symbol("unknown");
/** Nothing has happened yet: what a hook that waits for the conversation returns at first.
 * Its type is not known, so it equals the empty value of whatever it is compared with. */
export const UNSET = Symbol("unset");

/** A shared store's state: the page knows of its fields only what the server tells. */
export class StoreState {
  constructor(readonly flags: Readonly<Record<string, StoreFlag>>) {}

  /** A field the server told nothing about is not known: not that it is empty. */
  field(name: string): unknown {
    const flag = Object.hasOwn(this.flags, name) ? this.flags[name] : undefined;
    return flag === undefined ? UNKNOWN : flag === "empty" ? UNSET : flag === "set" ? SET : flag;
  }
}
/** Has a value, but the page is not told which. */
export const SET = Symbol("set");

type AstNode = { type: string; [key: string]: unknown };

/** The start value of a name in the module. `store`, where the caller knows the shared stores:
 * their state, for a hook that reads one. */
export type Lookup = ((name: string) => unknown) & { store?: StoreState };

/** Whether a condition holds when the conversation starts; undefined when the source does not
 * show it. */
export function holdsAtStart(condition: string, lookup: Lookup): boolean | undefined {
  let expression: AstNode;
  try {
    expression = parseExpression(condition, { plugins: ["jsx", "typescript"] }) as unknown as AstNode;
  } catch {
    // KEEP-JUSTIFIED: the blueprint cuts long conditions off, so some do not parse.
    return undefined;
  }
  return truthy(startValue(expression, lookup));
}

export function startValue(node: AstNode, lookup: Lookup): unknown {
  const of = (child: unknown) => startValue(child as AstNode, lookup);
  switch (node.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
      return node.value;
    case "NullLiteral":
      return null;
    case "TemplateLiteral": {
      const quasis = node.quasis as { value: { cooked?: string } }[];
      return quasis.length === 1 ? (quasis[0]!.value.cooked ?? UNKNOWN) : UNKNOWN;
    }
    case "Identifier":
      return node.name === "undefined" ? null : lookup(String(node.name));
    case "ArrayExpression":
      return (node.elements as (AstNode | null)[]).some((element) => element?.type === "SpreadElement")
        ? UNKNOWN
        : (node.elements as (AstNode | null)[]).map((element) => (element ? of(element) : null));
    case "ObjectExpression": {
      const entries = new Map<string, unknown>();
      for (const property of node.properties as AstNode[]) {
        const key = property.key as AstNode | undefined;
        if (property.type !== "ObjectProperty" || property.computed || !key) return UNKNOWN;
        entries.set(String(key.name ?? key.value), of(property.value));
      }
      return entries;
    }
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "ParenthesizedExpression":
      return of(node.expression);
    case "UnaryExpression": {
      if (node.operator !== "!") return UNKNOWN;
      const value = truthy(of(node.argument));
      return value === undefined ? UNKNOWN : !value;
    }
    case "LogicalExpression": {
      const left = of(node.left);
      if (node.operator === "??") return left === UNKNOWN ? UNKNOWN : isNothing(left) ? of(node.right) : left;
      const decides = node.operator === "||";
      const known = truthy(left);
      if (known === decides) return left;
      const right = of(node.right);
      // The left side is not known, but the right side alone can settle the truth of both.
      if (known === undefined) return truthy(right) === decides ? decides : UNKNOWN;
      return right;
    }
    case "ConditionalExpression": {
      const test = truthy(of(node.test));
      return test === undefined ? UNKNOWN : of(test ? node.consequent : node.alternate);
    }
    case "BinaryExpression":
      return compare(String(node.operator), of(node.left), of(node.right));
    case "MemberExpression":
    case "OptionalMemberExpression":
      return member(of(node.object), node, lookup);
    case "NewExpression": {
      const made = (node.callee as AstNode).name;
      const empty = (node.arguments as AstNode[]).length === 0;
      return empty && (made === "Set" || made === "Map") ? [] : UNKNOWN;
    }
    case "CallExpression":
    case "OptionalCallExpression":
      return call(node, lookup);
    default:
      return UNKNOWN;
  }
}

export function truthy(value: unknown): boolean | undefined {
  if (value === UNKNOWN || value instanceof StoreState) return undefined;
  return value === UNSET ? false : value === SET || Boolean(value);
}

function isNothing(value: unknown): boolean {
  return value === null || value === UNSET;
}

function member(object: unknown, node: AstNode, lookup: Lookup): unknown {
  const property = node.property as AstNode;
  const key = node.computed ? startValue(property, lookup) : String(property.name);
  const counts = key === "length" || key === "size";
  if (object instanceof StoreState) return typeof key === "string" ? object.field(key) : UNKNOWN;
  if (object === UNSET) return counts ? 0 : UNSET;
  if (object === null) return null;
  if (Array.isArray(object)) return counts ? object.length : typeof key === "number" ? (object[key] ?? null) : UNKNOWN;
  if (typeof object === "string") return key === "length" ? object.length : UNKNOWN;
  if (object instanceof Map) return typeof key === "string" ? (object.get(key) ?? null) : UNKNOWN;
  return UNKNOWN;
}

const HOOK = /^use[A-Z]/;
/** Hooks that never read a shared store: React's own, and Curb's for what the conversation
 * started with. */
const NO_STORE = new Set([
  "useAgentInfo", "useCall", "useCaller", "useVariant", "useClient", "useSession", "useRouter",
  "useState", "useReducer", "useMemo", "useRef", "useContext", "useCallback", "useId",
]);

/** What a hook returns at first: the source's own start value, or what a store hook reads. */
function hookValue(name: string, args: readonly AstNode[], lookup: Lookup): unknown {
  const [first, second] = args;
  if (name === "useState") return [first ? startValue(returned(first) ?? first, lookup) : null, UNKNOWN];
  if (name === "useReducer") return [second && args.length === 2 ? startValue(second, lookup) : UNKNOWN, UNKNOWN];
  if (name === "useMemo") {
    const body = first && returned(first);
    return body ? startValue(body, lookup) : UNKNOWN;
  }
  if (NO_STORE.has(name) || !lookup.store) return UNKNOWN;
  if (!first) return lookup.store;
  // `useStore((state) => state.field)`, and any expression on the state.
  const body = returned(first);
  const params = (first.params as AstNode[] | undefined) ?? [];
  if (!body || args.length !== 1 || params.length !== 1 || params[0]!.type !== "Identifier") return UNKNOWN;
  const store = lookup.store;
  const state = params[0]!.name;
  return startValue(body, Object.assign((read: string) => (read === state ? store : lookup(read)), { store }));
}

/** The expression an arrow function returns without a block. */
function returned(node: AstNode): AstNode | null {
  const body = node.type === "ArrowFunctionExpression" ? (node.body as AstNode) : null;
  return body && body.type !== "BlockStatement" ? body : null;
}

/** The calls conditions are made of: `Boolean(x)`, and asking an empty list or text. */
function call(node: AstNode, lookup: Lookup): unknown {
  const callee = node.callee as AstNode;
  const args = node.arguments as AstNode[];
  if (callee.type === "Identifier") {
    if (HOOK.test(String(callee.name))) return hookValue(String(callee.name), args, lookup);
    if (callee.name !== "Boolean" || args.length !== 1) return UNKNOWN;
    return truthy(startValue(args[0]!, lookup)) ?? UNKNOWN;
  }
  if (!/^(Optional)?MemberExpression$/.test(callee.type) || callee.computed) return UNKNOWN;
  const object = startValue(callee.object as AstNode, lookup);
  const method = String((callee.property as AstNode).name);
  const empty = object === UNSET || (Array.isArray(object) && object.length === 0);
  if (empty && ["some", "includes", "has"].includes(method)) return false;
  if (empty && method === "every") return true;
  if (method === "trim" && (typeof object === "string" || object === UNSET)) {
    return typeof object === "string" ? object.trim() : UNSET;
  }
  return UNKNOWN;
}

/** The empty value an unset one reads as next to `other`. */
function emptyLike(other: unknown): unknown {
  switch (typeof other) {
    case "string":
      return "";
    case "number":
      return 0;
    case "boolean":
      return false;
    default:
      return null;
  }
}

function compare(operator: string, left: unknown, right: unknown): unknown {
  if (left === UNKNOWN || right === UNKNOWN) return UNKNOWN;
  if (left instanceof StoreState || right instanceof StoreState) return UNKNOWN;
  if (left === UNSET && right === UNSET) return UNKNOWN;
  if (left === SET || right === SET) {
    const other = left === SET ? right : left;
    if (other !== null) return UNKNOWN;
    return /^!==?$/.test(operator) ? true : /^===?$/.test(operator) ? false : UNKNOWN;
  }
  const a = left === UNSET ? emptyLike(right) : left;
  const b = right === UNSET ? emptyLike(left) : right;
  const plain = (value: unknown) => value === null || typeof value !== "object";
  switch (operator) {
    case "===":
    case "==":
      return plain(a) || plain(b) ? a === b : UNKNOWN;
    case "!==":
    case "!=":
      return plain(a) || plain(b) ? a !== b : UNKNOWN;
  }
  if (typeof a !== "number" || typeof b !== "number") return UNKNOWN;
  switch (operator) {
    case "<":
      return a < b;
    case "<=":
      return a <= b;
    case ">":
      return a > b;
    case ">=":
      return a >= b;
    case "+":
      return a + b;
    case "-":
      return a - b;
    default:
      return UNKNOWN;
  }
}
