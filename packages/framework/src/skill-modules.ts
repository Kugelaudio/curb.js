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
/** Each runtime's own skills: component -> route path, for the agent the runtime runs. */
const byRuntime = new WeakMap<object, Map<object, string>>();

/** Record that `component` (a skill module's `default`) renders the skill at `path`. */
export function rememberSkillModule(component: Function, path: string): void {
  byComponent.set(component, path);
}

/** The route path a discovered skill module's component renders; undefined when no agent
 * discovered in this process has a route rendering this very component. */
export function skillPathOfComponent(component: Function): string | undefined {
  return byComponent.get(component);
}

/** Record the skills of the agent `runtime` runs, so a module resolves against that agent's
 * routes alone and not against a route of the same path in another agent. */
export function rememberRuntimeSkills(runtime: object, routes: ReadonlyArray<{ path: string; Component: unknown }>): void {
  byRuntime.set(runtime, new Map(routes.flatMap((route) => (typeof route.Component === "function" ? [[route.Component, route.path] as const] : []))));
}

/** The route path of the skill of `runtime`'s agent whose component is `component`; undefined
 * when that agent has no route rendering it, and null when nothing recorded the runtime's
 * skills (a runtime not built from a discovered agent). */
export function runtimeSkillPath(runtime: object, component: Function): string | undefined | null {
  const skills = byRuntime.get(runtime);
  return skills === undefined ? null : skills.get(component);
}
