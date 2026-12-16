/**
 * A model that decides when a caller has finished speaking, as a descriptor:
 * `kugelaudio.turn()` in `defineAgent({ turnTaking: { endOfTurn } })`. Plain and serializable,
 * like the speech and LLM descriptors of `curb/providers`. No imports: `defineAgent` and
 * `curb/providers` both check one with {@link turnDescriptorIssue}.
 */

/** How readily KugelTurn ends a turn. */
export const KUGEL_TURN_LEVELS = ["responsive", "conservative"] as const;

export type KugelaudioTurnOptions = {
  /** How readily KugelTurn ends a turn: "responsive" (default) or "conservative" (holds
   * longer through a pause mid-thought). */
  level?: (typeof KUGEL_TURN_LEVELS)[number];
};

/** A model that decides the end of a caller's turn: `kugelaudio.turn()`. */
export type TurnDescriptor = { provider: "kugelaudio"; kind: "turn"; options: KugelaudioTurnOptions };

/** Whether `value` is shaped like a turn descriptor: an object of kind "turn". */
export function isTurnDescriptor(value: unknown): value is TurnDescriptor {
  return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "turn";
}

/** Why `options` are not `kugelaudio.turn()` options, or null when they are. */
export function kugelTurnOptionsIssue(options: unknown): string | null {
  if (options === undefined) return null;
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    return `kugelaudio.turn(${JSON.stringify(options)}) is not an object of options.`;
  }
  const extra = Object.keys(options).filter((key) => key !== "level");
  if (extra.length > 0) return `kugelaudio.turn({ ${extra.join(", ")} }) is not an option of KugelTurn: it takes level.`;
  const level = (options as { level?: unknown }).level;
  if (level !== undefined && !(KUGEL_TURN_LEVELS as readonly unknown[]).includes(level)) {
    return `kugelaudio.turn({ level: ${JSON.stringify(level)} }) is neither "responsive" nor "conservative".`;
  }
  return null;
}

/** Why a value of kind "turn" is not a turn descriptor Curb can run, or null when it is. */
export function turnDescriptorIssue(descriptor: TurnDescriptor): string | null {
  const provider: unknown = descriptor.provider;
  if (provider !== "kugelaudio") {
    return `A turn descriptor of provider ${JSON.stringify(provider)} is not one Curb knows: the only one is kugelaudio.turn().`;
  }
  return kugelTurnOptionsIssue(descriptor.options ?? {});
}
