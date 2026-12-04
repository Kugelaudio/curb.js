import { createContext, useContext, useRef, useSyncExternalStore } from "react";
import type { z } from "zod";
import type { CallerInfo, CallInfo } from "./call-info.js";
import { callerInfo, callInfo } from "./call-info.js";
import { EXPERIMENT_INFO_PREFIX } from "./experiments.js";
import type { AgentInfo } from "./info-store.js";
import { AgentInfoStore } from "./info-store.js";
import type { SkillMeta } from "./routing.js";
import { declaredInfo } from "./skill-info.js";

/**
 * The store travels through context with a STABLE identity (the runtime
 * creates it once), so the provider itself never causes re-renders. Updates
 * reach components only through `useSyncExternalStore` subscriptions.
 */
const AgentInfoContext = createContext<AgentInfoStore | null>(null);

export function AgentInfoProvider({
  store,
  children,
}: {
  store: AgentInfoStore;
  children: React.ReactNode;
}) {
  return <AgentInfoContext.Provider value={store}>{children}</AgentInfoContext.Provider>;
}

/** The info store of the runtime rendering this component; null outside one. Its identity is
 * the runtime's, which is how per-runtime state elsewhere (agent stores) is found from outside. */
export function useAgentInfoStore(): AgentInfoStore | null {
  return useContext(AgentInfoContext);
}

/**
 * Read external session info from any component in the agent tree.
 *
 * ```tsx
 * const phone = useAgentInfo((info) => info["caller.phoneNumber"] as string | undefined);
 * ```
 *
 * A component only re-renders when the value IT selects changes — setting
 * unrelated keys is free. Selected values are compared by content, so a
 * selector may build a new array or object (`info.tags ?? []`, `({ a, b })`).
 * Selecting the whole object (`useAgentInfo()`) re-renders on any change;
 * prefer a selector.
 */
export function useAgentInfo(): AgentInfo;
export function useAgentInfo<T>(selector: (info: AgentInfo) => T): T;
/**
 * The call info a skill declares in its `meta.info`, typed by that schema:
 *
 * ```tsx
 * export const meta = { title: "Billing", info: z.object({ "order.id": z.string() }) } satisfies SkillMeta;
 * const info = useAgentInfo(meta); // { "order.id"?: string }
 * ```
 *
 * Only the declared keys, each parsed by its schema. A key that is absent or does not fit reads
 * `undefined`: when a required one is missing as the skill opens, a test run fails and a real
 * call logs `SKILL_INFO_MISSING` and goes on.
 */
export function useAgentInfo<const Meta extends SkillMeta>(meta: Meta): DeclaredAgentInfo<Meta>;
export function useAgentInfo<T>(source?: ((info: AgentInfo) => T) | SkillMeta): T | AgentInfo {
  if (typeof source === "function") return useInfoSelector("useAgentInfo", source);
  if (source !== undefined) {
    const schema = source.info;
    return useInfoSelector("useAgentInfo", (info) => (schema ? cachedDeclaredInfo(schema, info) : NO_DECLARED_INFO));
  }
  return useInfoSelector<AgentInfo>("useAgentInfo", (info) => info);
}

const NO_DECLARED_INFO: Readonly<Record<never, never>> = Object.freeze({});

/** The declared info parsed once per store snapshot and schema. The store keeps one snapshot
 * object until a value changes, and `useSyncExternalStore` reads it again and again in between:
 * parsing on every read would hand back a fresh `Map`, `Set` or class instance (compared by
 * identity) each time, which React takes for a change and renders forever. */
const declaredInfoCache = new WeakMap<AgentInfo, WeakMap<z.ZodObject, Record<string, unknown>>>();

function cachedDeclaredInfo(schema: z.ZodObject, info: AgentInfo): Record<string, unknown> {
  let bySchema = declaredInfoCache.get(info);
  if (!bySchema) declaredInfoCache.set(info, (bySchema = new WeakMap()));
  let parsed = bySchema.get(schema);
  if (!parsed) bySchema.set(schema, (parsed = declaredInfo(schema, info)));
  return parsed;
}

/** What `useAgentInfo(meta)` returns: each key `meta.info` declares, with its parsed type, and
 * nothing else. */
type DeclaredAgentInfo<Meta extends SkillMeta> = Meta["info"] extends z.ZodObject
  ? { readonly [Key in keyof z.output<Meta["info"]>]?: z.output<Meta["info"]>[Key] }
  : Readonly<Record<never, never>>;

/** The call's client context: its `client.<key>` info, keyed without the prefix. */
export type ClientInfo = Readonly<Record<string, string | undefined>>;

/**
 * What the caller's page said about this call (the web widget's `data-context`, a session's
 * `clientContext`), as a plain object without the `client.` prefix. A key the page did not
 * send reads `undefined`.
 *
 * ```tsx
 * // A logged-in user's page set the widget's context: widget.context = { email: user.email, name: user.name }
 * const { email, name } = useClient();
 * return email ? <Instruction>{`The caller's email address is "${email}". Do not ask for it.`}</Instruction> : null;
 * ```
 *
 * Set by the caller's page; good for prefilling, never proof of identity.
 *
 * Every value is text: a `client.*` value of any other type (only your own host's
 * `updateInfo` can set one) is left out. Read from the same store as `useAgentInfo` and
 * compared by content, so it is the same object until a `client.*` value changes.
 */
export function useClient(): ClientInfo {
  return useInfoSelector("useClient", clientInfo);
}

/**
 * The variant this call got in one of the agent's experiments (`defineAgent({ experiments })`), or
 * `undefined` when it got none: the agent declares no experiment of that name, or the host running
 * the conversation assigns no variants (`curb say`, `curb start`).
 *
 * ```tsx
 * // experiments: { greeting: { variants: { formal: 1, casual: 1 } } }
 * const greeting = useVariant("greeting");
 * return greeting === "casual"
 *   ? <Instruction>Greet the caller casually, by first name when you know it.</Instruction>
 *   : <Instruction>Greet the caller formally.</Instruction>;
 * ```
 *
 * A call keeps its variant from before its first turn to its end. A hosting platform assigns it
 * and reports the agent's goals per variant; `curb dev` and `curb test` draw one per conversation
 * by the same rule. The value is the session info `experiment.<name>`.
 */
export function useVariant(experiment: string): string | undefined {
  return useInfoSelector("useVariant", (info) => {
    const variant = info[`${EXPERIMENT_INFO_PREFIX}${experiment}`];
    return typeof variant === "string" ? variant : undefined;
  });
}

/**
 * Who is on the other end of a phone call: their number, only when it is a real one, and whether
 * they withheld it. Off the phone (a web call, `curb say`) the number is `undefined` and
 * `phoneNumberWithheld` is false.
 *
 * ```tsx
 * const { phoneNumber, phoneNumberWithheld } = useCaller();
 * if (phoneNumber) return <Instruction>{`The caller is calling from ${phoneNumber}.`}</Instruction>;
 * if (phoneNumberWithheld) return <Instruction>The caller withheld their number. Ask for it only if you need it.</Instruction>;
 * return null;
 * ```
 *
 * A number is what the caller's phone line says, not proof of identity: check `useCall().carrierVerified`
 * before you treat it as one. Read from the same store as `useAgentInfo` (`caller.phoneNumber`,
 * `caller.phoneNumberWithheld`) and compared by content, so it is the same object until a value changes.
 */
export function useCaller(): CallerInfo {
  return useInfoSelector("useCaller", callerInfo);
}

/**
 * The call itself: whether it is on a phone line, who placed it, the agent's own number on it, and
 * whether the carrier verified the caller's number.
 *
 * ```tsx
 * const { onPhone, direction } = useCall();
 * if (!onPhone) return null;
 * return direction === "outbound"
 *   ? <Instruction>You called this person. Say who you are and why you are calling.</Instruction>
 *   : <Instruction>Keep answers short: the caller is on the phone.</Instruction>;
 * ```
 *
 * Read from the same store as `useAgentInfo` (`call.channel`, `call.direction`, `call.agentNumber`,
 * `call.carrierVerified`) and compared by content, so it is the same object until a value changes.
 */
export function useCall(): CallInfo {
  return useInfoSelector("useCall", callInfo);
}

function clientInfo(info: AgentInfo): ClientInfo {
  // No prototype, so a key the page did not send reads undefined, `constructor` included.
  const client: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(info)) {
    if (key.startsWith("client.") && typeof value === "string") client[key.slice("client.".length)] = value;
  }
  return client;
}

/** One selector over the runtime's info store, re-rendering only when its result's contents change. */
function useInfoSelector<T>(hook: string, selector: (info: AgentInfo) => T): T {
  const store = useContext(AgentInfoContext);
  if (!store) {
    throw new Error(`${hook} must be used inside an agent runtime render.`);
  }
  const select = useStableSelector(selector);
  return useSyncExternalStore(store.subscribe, () => select(store.snapshot()));
}

/**
 * Wrap a store selector so a result with the same contents as the previous one IS the previous
 * one. `useSyncExternalStore` (and zustand on top of it) compares snapshots with `Object.is`,
 * so a selector returning a fresh array or object (`state.items ?? []`, `({ a: state.a })`,
 * `state.tasks.filter(...)`) reads as a change on every call and re-renders forever
 * ("Maximum update depth exceeded"). Comparing by content makes any selector that is a
 * function of the state safe.
 */
export function useStableSelector<S, T>(selector: (state: S) => T): (state: S) => T {
  const previous = useRef<{ value: T } | null>(null);
  return (state: S) => {
    const next = selector(state);
    const kept = previous.current;
    if (kept && equalContents(kept.value, next)) return kept.value;
    previous.current = { value: next };
    return next;
  };
}

/** Deep enough for anything a selector builds; deeper (or cyclic) data counts as changed. */
const MAX_COMPARE_DEPTH = 8;

/** Structural equality over plain data: arrays, plain objects and dates by content, everything
 * else (functions, class instances, maps) by identity. */
export function equalContents(left: unknown, right: unknown, depth = 0): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (depth >= MAX_COMPARE_DEPTH) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => equalContents(item, right[index], depth + 1));
  }
  if (left instanceof Date || right instanceof Date) {
    return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
  }
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(right, key) &&
      equalContents(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
        depth + 1,
      ),
  );
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
