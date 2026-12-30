import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { logInfo } from "../log.js";

/** Values only: neither audio nor transcript content belongs in a diagnostic record. */
export type GuardTrace = (event: string, fields?: Record<string, number | boolean | string | number[] | null>) => void;

/** The process-monotonic clock is shared by the guard and its local/relay playout. */
export function createGuardTrace(): GuardTrace | undefined {
  if (process.env.CURB_VOICE_GUARD_TRACE !== "1") return undefined;
  const callId = randomUUID();
  return (event, fields = {}) => logInfo("voice-timing", JSON.stringify({ callId, event, atMs: performance.now(), ...fields }));
}
