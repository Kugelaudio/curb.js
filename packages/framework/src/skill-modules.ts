/**
 * Which route each skill module was discovered at, so a test can name a skill by its module
 * (`import * as Refund from "./refund/skill.js"`) where a host names it by its route path.
 *
 * A scenario file and the agent's discovery import a skill by the same file URL, so they hold
 * the same module, and its `default` is the component a route renders. Modules are matched by
 * that identity only: a copy of a module (another loader, a bundle) or a component that merely
 * looks the same is no skill of the agent. Route path strings stay the stable form.
 */

/** Every discovered component, by the route paths it renders (`createSkillRoutes`): one, unless
 * several skill.tsx files, in one agent or several, export the same component. */
const byComponent = new WeakMap<object, Set<string>>();
/** Each runtime's own skills, as the agent's discovery registered its routes. */
const byRuntime = new WeakMap<object, RuntimeSkills>();

/** The skills of the agent one runtime runs: every route path, in route order, and the paths
 * each component renders. */
export type RuntimeSkills = { paths: readonly string[]; components: ReadonlyMap<object, readonly string[]> };

/** Record that `component` (a skill module's `default`) renders the skill at `path`. */
export function rememberSkillModule(component: Function, path: string): void {
  const paths = byComponent.get(component) ?? new Set<string>();
  paths.add(path);
  byComponent.set(component, paths);
}

/** The route paths a discovered skill module's component renders, in any agent discovered in
 * this process; empty when none has a route rendering this very component. */
export function skillPathsOfComponent(component: Function): string[] {
  return [...(byComponent.get(component) ?? [])].sort();
}

/** Record the skills of the agent `runtime` runs, from its registered routes, so a test's skill
 * resolves against that agent alone, without rendering anything. */
export function rememberRuntimeSkills(runtime: object, routes: ReadonlyArray<{ path: string; Component: unknown }>): void {
  const components = new Map<object, string[]>();
  for (const route of routes) {
    if (typeof route.Component === "function") components.set(route.Component, [...(components.get(route.Component) ?? []), route.path]);
  }
  byRuntime.set(runtime, { paths: routes.map((route) => route.path), components });
}

/** The skills of the agent `runtime` runs; undefined when nothing recorded them (a runtime not
 * built from a discovered agent). */
export function runtimeSkills(runtime: object): RuntimeSkills | undefined {
  return byRuntime.get(runtime);
}
