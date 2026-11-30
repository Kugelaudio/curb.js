/**
 * One web search for `<WebSearch>`, on its {@link SearchProvider} (`kugelaudio.search()` unless
 * the author passes another). The same for every provider: a declared `key` must be set, the
 * search is held to its time limit (its `signal` aborts, and a search that ignores it is no
 * longer waited for), at most `count` results with a `url` are kept, and nothing throws. A
 * search that fails comes back as `{ ok: false }` with a line for the model, so a call goes on
 * without it, and one line for the developer log.
 *
 * Browser-safe: no Node imports, so `src/index.ts` can export the block.
 */

import { searchKey, type Env } from "../../provider-keys.js";
import type { SearchProvider, WebSearchResult } from "../../providers.js";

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

export type WebSearchOutcome =
  | { ok: true; results: WebSearchResult[] }
  | { ok: false; /** For the model: what happened and what to do instead. */ message: string; /** For the developer log. */ log: string };

export type WebSearchDeps = {
  env?: Env;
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

/** Why `provider` is not a {@link SearchProvider}, or null when it is. */
export function searchProviderProblem(provider: unknown): string | null {
  if (typeof provider !== "object" || provider === null) return "it is not an object";
  const { id, key, search } = provider as Record<string, unknown>;
  if (typeof id !== "string" || id.trim() === "") return "its id is not a non-empty string";
  if (key !== undefined && (typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))) {
    return "its key is not the name of an environment variable";
  }
  if (typeof search !== "function") return "it has no search function";
  return null;
}

/** Search the web for `query` (trimmed, valid per {@link webSearchQueryProblem}) on `provider`. */
export async function runWebSearch(
  provider: SearchProvider,
  query: string,
  count: number,
  deps: WebSearchDeps = {},
): Promise<WebSearchOutcome> {
  // The default keeps the log lines it always had; another search is named in them.
  const label = provider.id === "kugelaudio" ? "web search" : `web search (${provider.id})`;
  if (provider.key !== undefined) {
    const variable = searchKey(provider.key);
    if (!variable.read(deps.env ?? processEnv())) {
      const fix =
        variable.name === "KUGELAUDIO_API_KEY" ? "Run `npx curb login`, or set KUGELAUDIO_API_KEY." : `Set ${variable.name} in the project's .env.`;
      return {
        ok: false,
        message: `Web search is not set up for this agent. ${ANSWER_WITHOUT}`,
        log: `[curb] ${label}: ${variable.name} is not set, so <WebSearch> cannot search with ${provider.id}. ${fix}`,
      };
    }
  }
  const timeoutMs = deps.timeoutMs ?? WEB_SEARCH_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Settles when the time is up, even for a search that ignores its signal.
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const reason = new Error(`no answer within ${timeoutMs / 1000} s`);
      reason.name = "TimeoutError";
      controller.abort(reason);
      reject(reason);
    }, timeoutMs);
  });
  expired.catch(() => {
    // KEEP-JUSTIFIED: read by the race below; a search that answered first leaves it unread.
  });
  try {
    const answer: unknown = await Promise.race([provider.search(query, { count, signal: controller.signal }), expired]);
    if (!Array.isArray(answer)) {
      return { ok: false, message: unavailable(), log: `[curb] ${label} failed: it returned no list of results` };
    }
    return { ok: true, results: answer.flatMap(result).slice(0, count) };
  } catch (error) {
    if (timedOut) {
      return {
        ok: false,
        message: `The web search did not answer in time. ${ANSWER_WITHOUT}`,
        log: `[curb] ${label}: no answer within ${timeoutMs / 1000} s`,
      };
    }
    return { ok: false, message: unavailable(), log: `[curb] ${label} failed: ${errorText(error)}` };
  } finally {
    clearTimeout(timer);
  }
}

function unavailable(): string {
  return `The web search is unavailable right now. ${ANSWER_WITHOUT}`;
}

/** A result as the model gets it; anything without a `url` string is dropped. */
function result(value: unknown): WebSearchResult[] {
  if (typeof value !== "object" || value === null) return [];
  const { title, url, snippet } = value as Record<string, unknown>;
  if (typeof url !== "string") return [];
  return [{ title: typeof title === "string" ? title.trim() : "", url, snippet: typeof snippet === "string" ? snippet.trim() : "" }];
}

function processEnv(): Env {
  return (globalThis as { process?: { env?: Env } }).process?.env ?? {};
}

function errorText(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  if (cause && typeof cause.code === "string") return cause.code;
  return error instanceof Error ? error.message : String(error);
}
