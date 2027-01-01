import { parseExpression } from "@babel/parser";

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

/** Has a value, but the page is not told which. */
export const SET = Symbol("set");

type AstNode = { type: string; [key: string]: unknown };

/** The start value of a name in the module. */
export type Lookup = (name: string) => unknown;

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
  if (value === UNKNOWN) return undefined;
  return value === UNSET ? false : value === SET || Boolean(value);
}

function isNothing(value: unknown): boolean {
  return value === null || value === UNSET;
}

function member(object: unknown, node: AstNode, lookup: Lookup): unknown {
  const property = node.property as AstNode;
  const key = node.computed ? startValue(property, lookup) : String(property.name);
  const counts = key === "length" || key === "size";
  if (object === UNSET) return counts ? 0 : UNSET;
  if (object === null) return null;
  if (Array.isArray(object)) return counts ? object.length : typeof key === "number" ? (object[key] ?? null) : UNKNOWN;
  if (typeof object === "string") return key === "length" ? object.length : UNKNOWN;
  if (object instanceof Map) return typeof key === "string" ? (object.get(key) ?? null) : UNKNOWN;
  return UNKNOWN;
}

/** The calls conditions are made of: `Boolean(x)`, and asking an empty list or text. */
function call(node: AstNode, lookup: Lookup): unknown {
  const callee = node.callee as AstNode;
  const args = node.arguments as AstNode[];
  if (callee.type === "Identifier") {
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
