import type { Agent, fetch as UndiciFetch } from "undici";

/**
 * How long an idle connection to the model provider is kept for the next request.
 *
 * Node's fetch closes it after 4 s. A voice agent's turns come further apart than that
 * (the caller speaks, then hears the reply), so every turn opened a new TCP and TLS
 * connection before its request could leave: one round trip more for TCP, one or two for
 * TLS, before the model starts. Kept below the idle limit of common HTTP front ends, so the
 * client closes first; a server's own `Keep-Alive: timeout` hint wins when shorter, and a
 * longer one is cut to this.
 */
export const LLM_KEEP_ALIVE_MS = 30_000;

/** Where Node's fetch/undici stores its global dispatcher, and where `bin/dispatcher-snapshot.js`
 * records Node's own default dispatcher before any project code runs. */
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");
const NODE_DEFAULT_DISPATCHER = Symbol.for("curb.nodeDefaultDispatcher");

type UndiciModule = { Agent: typeof Agent; fetch: typeof UndiciFetch };
let undiciPromise: Promise<UndiciModule> | undefined;
function loadUndici(): Promise<UndiciModule> {
  return (undiciPromise ??= import("undici"));
}

/** Whether requests would go out over Node's default dispatcher, by identity: the one recorded
 * before any project code ran. Any other global dispatcher is the application's transport and
 * is kept; so is every dispatcher when none was recorded (Curb used without its CLI, a proxy from
 * `NODE_USE_ENV_PROXY`, a preload that installed one). */
export function usesDefaultTransport(): boolean {
  const store = globalThis as Record<symbol, unknown>;
  const nodeDefault = store[NODE_DEFAULT_DISPATCHER];
  return nodeDefault !== undefined && store[GLOBAL_DISPATCHER] === nodeDefault;
}

/**
 * A fetch that keeps an idle connection open for `idleMs` when requests take the default
 * transport, and is Node's own fetch otherwise. undici's own fetch with its own pool, the same
 * undici the AI SDK loads at runtime, so the two never disagree on versions.
 *
 * RISK: a request can fail on a connection the server closed in the same instant it was
 * reused; the AI SDK reports that as a retryable "Cannot connect to API" and sends it again
 * (unless the caller set `maxRetries: 0`).
 */
export function createKeepAliveFetch(idleMs: number): typeof globalThis.fetch {
  let dispatcher: Agent | undefined;
  return async (input, init) => {
    if (!usesDefaultTransport()) return globalThis.fetch(input, init);
    const { Agent: UndiciAgent, fetch: undiciFetch } = await loadUndici();
    dispatcher ??= new UndiciAgent({ keepAliveTimeout: idleMs, keepAliveMaxTimeout: idleMs });
    // undici's Request and Response are the classes Node's own fetch is built from; the DOM
    // lib types them separately.
    return (await undiciFetch(
      input as Parameters<typeof undiciFetch>[0],
      { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher },
    )) as unknown as Response;
  };
}

/** The fetch every model provider's SDK is given. */
export const keepAliveFetch = createKeepAliveFetch(LLM_KEEP_ALIVE_MS);

/** Preload undici before the first model turn so the first request pays no dynamic-import delay. */
export async function warmKeepAliveFetch(): Promise<void> {
  if (!usesDefaultTransport()) return;
  await loadUndici();
}
