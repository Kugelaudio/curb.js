import { AgentAuthoringError, AUTHORING_DIAGNOSTIC_CODES } from "../../authoring.js";
import { kugelaudio, type SearchProvider, type WebSearchResult } from "../../providers.js";
import { ToolInputError, type ToolMark, type ToolResult } from "../../types.js";
import {
  DEFAULT_WEB_SEARCH_RESULTS,
  MAX_WEB_SEARCH_QUERY_CHARS,
  MAX_WEB_SEARCH_RESULTS,
  runWebSearch,
  searchProviderProblem,
  webSearchQueryProblem,
  type WebSearchDeps,
} from "./search.js";

/**
 * Web search: a ready tool the model calls to look something up on the web, on its `provider`:
 * `kugelaudio.search()` by default (KugelAudio's AI gateway on the project's
 * `KUGELAUDIO_API_KEY`), or a {@link SearchProvider} of the author's own. Off unless rendered: an
 * agent searches only where `<WebSearch />` is, in the agent or in one skill.
 *
 *   <WebSearch />
 *   <WebSearch description="Look up today's opening hours of a branch." results={3} maxCallsPerConversation={5} />
 *   <WebSearch provider={{ id: "intranet", key: "INTRANET_TOKEN", search: (query, { count, signal }) => ... }} />
 *
 * The query schema, time limit, call limit and failure handling are this component's, for every
 * provider: a search that fails or takes too long returns a failed result telling the model to
 * answer without it, so the call goes on; the developer log says why. The tool carries a mark
 * ({@link WEB_SEARCH_BLOCK}) with the provider's declared key, which `curb check` and `curb dev`'s
 * startup check read. Browser-safe: no Node imports.
 */

/** The block id the tool is marked with (`runtime.markedTools`). */
export const WEB_SEARCH_BLOCK = "web-search";

/** The keys the `<WebSearch>` tools rendered now declare, read from their marks: what
 * `curb check` lists and `curb dev`'s startup check requires. */
export function webSearchKeys(runtime: {
  markedTools(block: string): Array<{ name: string; mark: ToolMark }>;
}): { provider: string; key: string }[] {
  return runtime.markedTools(WEB_SEARCH_BLOCK).flatMap(({ mark }) =>
    typeof mark.key === "string" ? [{ provider: String(mark.provider), key: mark.key }] : [],
  );
}

/** `<WebSearch>`: what the model may call and how much it gets back. */
export interface WebSearchProps {
  /** The tool's name for the model. Default "web_search". */
  name?: string;
  /** When the model should search. Default: current facts it does not know. */
  description?: string;
  /** How many results one search returns, 1 to 10. Default 5. Fewer is faster to read aloud
   * from and costs the model fewer tokens; each search is billed once, whatever the count. */
  results?: number;
  /** The most searches in one conversation, as on `<Tool>`. Default: no limit. */
  maxCallsPerConversation?: number;
  /** Where the search runs. Default `kugelaudio.search()`. */
  provider?: SearchProvider;
}

/** What the model gets back from a search. */
export type WebSearchToolData = { query: string; results: WebSearchResult[] };

/** Run one search for the tool and shape its result for the model (tests pass `deps`). */
export async function webSearchToolResult(
  name: string,
  input: Record<string, unknown>,
  results: number,
  provider: SearchProvider,
  deps: WebSearchDeps & { error?: (line: string) => void } = {},
): Promise<ToolResult> {
  const query = typeof input.query === "string" ? input.query.trim() : "";
  const problem = webSearchQueryProblem(query);
  if (problem) {
    throw new ToolInputError(
      `${name} needs query: a short web search in plain words, at most ${MAX_WEB_SEARCH_QUERY_CHARS} characters (${problem}). Nothing was searched.`,
    );
  }
  const outcome = await runWebSearch(provider, query, results, deps);
  if (!outcome.ok) {
    (deps.error ?? ((line: string) => console.error(line)))(outcome.log);
    return { ok: false, message: outcome.message };
  }
  const data: WebSearchToolData = { query, results: outcome.results };
  return {
    ok: true,
    message:
      outcome.results.length === 0
        ? "The search found nothing. Say so, or answer from what you know."
        : `${outcome.results.length} results. Use them only as far as they answer the question, and name the source when it matters.`,
    data,
  };
}

/** `<WebSearch />`: the model can search the web while this is rendered. */
export function WebSearch({ name, description, results, maxCallsPerConversation, provider }: WebSearchProps) {
  const providerProblem = provider === undefined ? null : searchProviderProblem(provider);
  if (providerProblem) {
    throw new AgentAuthoringError({
      code: AUTHORING_DIAGNOSTIC_CODES.invalidProp,
      severity: "error",
      message: `WebSearch got a provider that is not a search provider: ${providerProblem}.`,
      location: { component: "WebSearch" },
      fix:
        "Leave provider out for kugelaudio.search(), or pass { id, key?, search(query, { count, signal }) } " +
        "where search resolves to [{ title, url, snippet }] and key names the environment variable it reads.",
    });
  }
  const search = provider ?? kugelaudio.search();
  if (results !== undefined && !(Number.isInteger(results) && results >= 1 && results <= MAX_WEB_SEARCH_RESULTS)) {
    throw new AgentAuthoringError({
      code: AUTHORING_DIAGNOSTIC_CODES.invalidProp,
      severity: "error",
      message: `WebSearch got results=${JSON.stringify(results) ?? String(results)}, which is not a whole number from 1 to ${MAX_WEB_SEARCH_RESULTS}.`,
      location: { component: "WebSearch" },
      fix: `Pass results from 1 to ${MAX_WEB_SEARCH_RESULTS}, or leave it out for ${DEFAULT_WEB_SEARCH_RESULTS}.`,
    });
  }
  const toolName = name ?? "web_search";
  const count = results ?? DEFAULT_WEB_SEARCH_RESULTS;
  // The intrinsic tool, as `<TransferCallTool>`'s: an authored `<Tool onCall>` exposes no
  // arguments, and the model must send its query.
  return (
    <agent-tool
      name={toolName}
      icon="search"
      description={
        description ??
        "Search the web for current facts you do not know (news, prices, opening hours, public information). " +
          "Tell the caller first that you are looking it up. Do not search for what the conversation or your instructions already say."
      }
      inputSchema={{
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "What to search for, in a few plain words, as you would type it into a search engine.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      }}
      maxCallsPerConversation={maxCallsPerConversation}
      mark={{ block: WEB_SEARCH_BLOCK, provider: search.id, ...(search.key === undefined ? {} : { key: search.key }) }}
      onCall={(input: Record<string, unknown>) => webSearchToolResult(toolName, input, count, search)}
    />
  );
}
