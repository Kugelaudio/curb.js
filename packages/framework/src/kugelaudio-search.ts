/**
 * `kugelaudio.search()`: web search on KugelAudio's AI gateway (`POST /v1/ai/search`), billed to
 * the project's `KUGELAUDIO_API_KEY`. The gateway searches with its own keys, so the project
 * needs no search key of its own. `<WebSearch>` runs it like any other search provider (time
 * limit, failure handling, logging); a failure here is an Error whose message is the line for
 * the developer log, and carries no key.
 *
 * Browser-safe: only `fetch`, so `curb/providers` can export it.
 */

import { kugelaudioGatewayUrl, LLM_KEYS, type Env } from "./provider-keys.js";
import type { SearchProvider, WebSearchResult } from "./providers.js";

/** The search, reading the environment and `fetch` when it runs (tests pass their own). */
export function kugelaudioSearch(deps: { env?: Env; fetch?: typeof fetch } = {}): SearchProvider {
  const { key } = LLM_KEYS.kugelaudio;
  return {
    id: "kugelaudio",
    key: key.name,
    async search(query, { count, signal }) {
      const env = deps.env ?? processEnv();
      const apiKey = key.read(env);
      if (!apiKey) throw new Error(`${key.name} is not set`);
      let response: Response;
      try {
        response = await (deps.fetch ?? fetch)(`${kugelaudioGatewayUrl(env)}/search`, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ query, count }),
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        throw new Error(`the AI gateway could not be reached (${errorText(error)})`);
      }
      if (!response.ok) {
        const { code, message } = await gatewayError(response);
        throw new Error(`refused (HTTP ${response.status}${code ? ` ${code}` : ""})${message ? `: ${message}` : ""}`);
      }
      let body: { results?: unknown };
      try {
        body = (await response.json()) as { results?: unknown };
      } catch (error) {
        if (signal.aborted) throw error;
        throw new Error(`the answer could not be read (${errorText(error)})`);
      }
      return Array.isArray(body.results) ? (body.results as WebSearchResult[]) : [];
    },
  };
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
