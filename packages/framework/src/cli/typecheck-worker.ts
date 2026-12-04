/**
 * The type check of `curb check` in a worker thread, so it runs beside loading and rendering the
 * agent instead of before them. TypeScript's parse and bind of the project's types is most of a
 * check's time; the agent's modules load meanwhile on the main thread.
 */
import { parentPort, workerData } from "node:worker_threads";
import { typeCheckProject } from "./typecheck.js";

const { projectRoot, agentId } = workerData as { projectRoot: string; agentId: string };
try {
  parentPort?.postMessage({ ok: true, result: await typeCheckProject(projectRoot, agentId) });
} catch (error) {
  parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.stack ?? error.message : String(error) });
}
