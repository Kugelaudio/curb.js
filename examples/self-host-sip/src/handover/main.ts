/**
 * `npm run handover`: puts callers through to a person. Runs beside the worker, on its management
 * port: the agent asks for a transfer there, and this process dials the person through the
 * outbound trunk `npm run sip:setup` made, waits for them to answer and connects the audio.
 *
 * On SIGTERM it goes on while the worker still has calls or a transfer is running, then exits.
 * A second signal hangs up and exits at once.
 */
import { createServer } from "node:http";
import { hostname } from "node:os";
import { dispose } from "@livekit/rtc-node";
import pkg from "../../package.json" with { type: "json" };
import { exitWithProblems } from "../sip/settings";
import { createLiveKitTelephony } from "./livekit";
import { readHandoverSettings } from "./settings";
import { createTransfers } from "./transfers";
import { createWorkerClient } from "./worker-events";

const read = readHandoverSettings(process.env, pkg.name);
if (!read.ok) exitWithProblems("The handover is not configured", read.problems);
const { settings } = read;

const log = (message: string) => console.log(`handover: ${message}`);
const { host, port } = settings.health;
const worker = createWorkerClient({ url: settings.managementUrl, token: settings.managementToken, log });
const telephony = createLiveKitTelephony({
  url: settings.sip.livekitUrl,
  apiUrl: settings.sip.livekitApiUrl,
  apiKey: settings.sip.livekitApiKey,
  apiSecret: settings.sip.livekitApiSecret,
  instance: `${hostname()}-${port}`,
  log,
});
const transfers = createTransfers({ telephony, send: worker.send, allowedTargets: settings.allowedTargets, log });

const health = createServer((request, response) => {
  if (request.url !== "/health") {
    response.writeHead(404).end();
    return;
  }
  const ok = worker.connected();
  response.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
  response.end(JSON.stringify({ ok, activeTransfers: transfers.active() }));
});
health.on("error", (error) => {
  console.error(`handover: could not listen on HANDOVER_HEALTH_ADDR: ${error.message}`);
  process.exit(1);
});
health.listen(port, host.replace(/^\[|\]$/g, ""));

const stop = new AbortController();
let draining = false;
async function exit(code: number): Promise<never> {
  stop.abort();
  health.close();
  await dispose();
  process.exit(code);
}
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (draining) {
      void telephony.cleanUp().finally(() => exit(1));
      return;
    }
    draining = true;
    log(`${signal}: finishing ${transfers.active()} transfers and the worker's calls`);
    const timer = setInterval(() => {
      if (worker.connected() || transfers.active() > 0) return;
      clearInterval(timer);
      void exit(0);
    }, 500);
  });
}

await telephony.cleanUp().catch((error: unknown) => log(`could not look for lines left by an earlier run: ${error instanceof Error ? error.message : String(error)}`));
void worker.follow(transfers.onRecord, stop.signal);
