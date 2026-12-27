import { randomUUID } from "node:crypto";

const ERROR_TYPES = new Set(["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "URIError", "AggregateError"]);
const DEFAULT_HOST = "https://eu.i.posthog.com";

// Keep release-owned frame locations. A user's file path, function name and error text can
// contain arbitrary account data or credentials, so do not put those strings on the wire.
const PACKAGE_FRAME = /[/\\]curb\.js[/\\](?:dist|src)[/\\]((?:cli|server)[/\\][a-z\d_./\\-]+|cli\.js|chunk-[a-z\d]+\.js):([1-9]\d*):([1-9]\d*)\)?$/i;

export async function reportCliException(
  error: unknown,
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  send: typeof fetch = fetch,
): Promise<void> {
  const apiKey = env.CURB_POSTHOG_KEY?.trim();
  if (!apiKey || env.CURB_POSTHOG_CAPTURE_EXCEPTIONS === "off") return;

  try {
    const host = new URL(env.CURB_POSTHOG_HOST || DEFAULT_HOST);
    if (host.protocol !== "https:") throw new Error("PostHog needs an HTTPS ingest host");
    const kind = error instanceof Error && ERROR_TYPES.has(error.name) ? error.name : "Error";
    const frames = (error instanceof Error ? error.stack ?? "" : "").split("\n").slice(1, 21).flatMap((line) => {
      const match = PACKAGE_FRAME.exec(line);
      // PostHog leaves a frame unprocessed without `platform` and `function`.
      return match ? [{ platform: "node:javascript", function: "?", in_app: true, filename: match[1].replaceAll("\\", "/"), lineno: Number(match[2]), colno: Number(match[3]) }] : [];
    }).reverse();
    const response = await send(new URL("/i/v0/e/", host), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        api_key: apiKey,
        distinct_id: randomUUID(),
        event: "$exception",
        properties: {
          $process_person_profile: false,
          $exception_source: "curb_cli",
          $exception_list: [{
            type: kind,
            value: `Unexpected failure running curb ${command}`,
            mechanism: { handled: true, type: "generic" },
            ...(frames.length ? { stacktrace: { frames, type: "raw" } } : {}),
          }],
        },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(1000),
    });
    if (!response.ok) throw new Error("PostHog rejected the report");
  } catch {
    // KEEP-JUSTIFIED: an analytics failure must preserve the original CLI error and exit code.
    if (env.DEBUG) console.error("Curb exception report was unavailable.");
  }
}
