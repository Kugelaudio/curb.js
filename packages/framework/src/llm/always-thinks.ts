/** Claude models that always think before answering: they refuse `disabled` and have no lower mode. */
const ALWAYS_THINKS = /claude-(opus-5-[56]|sonnet-5-6|fable-5|mythos-5)(?!\d)/;

/** Whether this Anthropic model has no way to turn thinking off. */
export function alwaysThinks(modelName: string): boolean {
  return ALWAYS_THINKS.test(modelName);
}
