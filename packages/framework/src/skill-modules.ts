/**
 * Which route each skill module was discovered at, so a test can name a skill by its module
 * (`import * as Refund from "./refund/skill.js"`) where a host names it by its route path.
 *
 * A scenario file and the agent's discovery import a skill by the same file URL, so they hold
 * the same module, and its `default` is the component a route renders. Modules are matched by
 * that identity only: a copy of a module (another loader, a bundle) or a component that merely
 * looks the same is no skill of the agent. Route path strings stay the stable form.
 */

/** Every discovered component, by the route path it renders (`createSkillRoutes`). */
const byComponent = new WeakMap<object, string>();
/** Each runtime's own skills, as the agent's discovery registered its routes. */
const byRuntime = new WeakMap<object, RuntimeSkills>();

/** The skills of the agent one runtime runs: every route path, in route order, and the
 * component each renders. */
export type RuntimeSkills = { paths: readonly string[]; components: ReadonlyMap<object, string> };

/** Record that `component` (a skill module's `default`) renders the skill at `path`. */
export function rememberSkillModule(component: Function, path: string): void {
  byComponent.set(component, path);
}

/** The route path a discovered skill module's component renders; undefined when no agent
 * discovered in this process has a route rendering this very component. */
export function skillPathOfComponent(component: Function): string | undefined {
  return byComponent.get(component);
}

/** Record the skills of the agent `runtime` runs, from its registered routes, so a test's skill
 * resolves against that agent alone, without rendering anything. */
export function rememberRuntimeSkills(runtime: object, routes: ReadonlyArray<{ path: string; Component: unknown }>): void {
  byRuntime.set(runtime, {
    paths: routes.map((route) => route.path),
    components: new Map(routes.flatMap((route) => (typeof route.Component === "function" ? [[route.Component, route.path] as const] : []))),
  });
}

/** The skills of the agent `runtime` runs; undefined when nothing recorded them (a runtime not
 * built from a discovered agent). */
export function runtimeSkills(runtime: object): RuntimeSkills | undefined {
  return byRuntime.get(runtime);
}
