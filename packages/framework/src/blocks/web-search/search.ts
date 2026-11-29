/**
 * One web search on KugelAudio's AI gateway (`POST /v1/ai/search`), billed to the project's
 * `KUGELAUDIO_API_KEY`: the gateway searches with its own keys, so the project needs no search
 * key of its own.
 *
 * Never throws. A search that fails (no key, a refusal, no answer within the time limit) comes
 * back as `{ ok: false }` with a line for the model, so a call goes on without the search, and
 * one line for the developer log, which carries no key.
 *
 * Browser-safe: only `fetch`, so `src/index.ts` can export the block.
 */

import { kugelaudioGatewayUrl, LLM_KEYS, type Env } from "../../provider-keys.js";

/** Most results one search returns, the gateway's own limit. */
export const MAX_WEB_SEARCH_RESULTS = 10;
/** Results of a `<WebSearch>` without `results`. */
export const DEFAULT_WEB_SEARCH_RESULTS = 5;
/** The gateway's own limits on a query. */
export const MAX_WEB_SEARCH_QUERY_CHARS = 400;
const MAX_QUERY_WORDS = 50;
/** How long a search may take. The gateway gives up on its side after 8 s; this leaves room for
 * the way there and back, and no longer, because a caller is waiting. */
export const WEB_SEARCH_TIMEOUT_MS = 10_000;

export type WebSearchResult = { title: string; url: string; snippet: string };

export type WebSearchOutcome =
  | { ok: true; results: WebSearchResult[] }
  | { ok: false; /** For the model: what happened and what to do instead. */ message: string; /** For the developer log. */ log: string };

export type WebSearchDeps = {
  env?: Env;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

const ANSWER_WITHOUT = "Answer from what you already know, and say so if the caller needs current information.";

/** Why a query is not one the gateway takes, or null when it is. */
export function webSearchQueryProblem(query: string): string | null {
  if (query === "") return "query is empty";
  if ([...query].length > MAX_WEB_SEARCH_QUERY_CHARS || query.split(/\s+/).length > MAX_QUERY_WORDS) {
    return `query is longer than ${MAX_WEB_SEARCH_QUERY_CHARS} characters or ${MAX_QUERY_WORDS} words`;
  }
  return null;
}

/** Search the web for `query` (trimmed, valid per {@link webSearchQueryProblem}). */
export async function searchWeb(query: string, count: number, deps: WebSearchDeps = {}): Promise<WebSearchOutcome> {
  const env = deps.env ?? processEnv();
  const apiKey = LLM_KEYS.kugelaudio.key.read(env);
  if (!apiKey) {
    return {
      ok: false,
      message: `Web search is not set up for this agent. ${ANSWER_WITHOUT}`,
      log: "[curb] web search: KUGELAUDIO_API_KEY is not set, so <WebSearch> cannot search. Run `npx curb login`, or set KUGELAUDIO_API_KEY.",
    };
  }
  const timeoutMs = deps.timeoutMs ?? WEB_SEARCH_TIMEOUT_MS;
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(`${kugelaudioGatewayUrl(env)}/search`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, count }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = (error as { name?: unknown } | null)?.name === "TimeoutError";
    return {
      ok: false,
      message: `The web search did not answer in time. ${ANSWER_WITHOUT}`,
      log: `[curb] web search: ${timedOut ? `no answer within ${timeoutMs / 1000} s` : `the AI gateway could not be reached (${errorText(error)})`}`,
    };
  }
  if (!response.ok) {
    const { code, message } = await gatewayError(response);
    return {
      ok: false,
      message: `The web search is unavailable right now. ${ANSWER_WITHOUT}`,
      log: `[curb] web search refused (HTTP ${response.status}${code ? ` ${code}` : ""})${message ? `: ${message}` : ""}`,
    };
  }
  try {
    const body = (await response.json()) as { results?: unknown };
    const results = Array.isArray(body.results) ? body.results.flatMap(result) : [];
    return { ok: true, results };
  } catch (error) {
    return {
      ok: false,
      message: `The web search is unavailable right now. ${ANSWER_WITHOUT}`,
      log: `[curb] web search: the answer could not be read (${errorText(error)})`,
    };
  }
}

function result(value: unknown): WebSearchResult[] {
  if (typeof value !== "object" || value === null) return [];
  const { title, url, snippet } = value as Record<string, unknown>;
  if (typeof url !== "string") return [];
  return [{ title: typeof title === "string" ? title : "", url, snippet: typeof snippet === "string" ? snippet : "" }];
}

/** The gateway's error, `{ "error": { "code", "message" } }`, as far as it reads. */
async function gatewayError(response: Response): Promise<{ code?: string; message?: string }> {
  try {
    const body = (await response.json()) as { error?: { code?: unknown; message?: unknown } };
    const code = typeof body.error?.code === "string" ? body.error.code : undefined;
    const message = typeof body.error?.message === "string" ? body.error.message : undefined;
    return { ...(code ? { code } : {}), ...(message ? { message } : {}) };
  } catch {
    // KEEP-JUSTIFIED: the status alone is reported when the body is not the gateway's JSON.
    return {};
  }
}

function processEnv(): Env {
  return (globalThis as { process?: { env?: Env } }).process?.env ?? {};
}

function errorText(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  if (cause && typeof cause.code === "string") return cause.code;
  return error instanceof Error ? error.message : String(error);
}
