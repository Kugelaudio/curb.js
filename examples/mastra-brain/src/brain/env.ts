/**
 * A setting from the environment, or undefined when it is unset, empty or only whitespace. A
 * copied `.env.example` sets every name it lists, so `NAME=` must count as not set, or it would
 * shadow the default it is documented to fall back to.
 */
export function setting(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}
