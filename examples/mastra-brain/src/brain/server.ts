/**
 * `npm run brain`: serves the Mastra agents as an OpenAI-compatible endpoint, so the Curb agent
 * reaches them with `openaiCompatible({ baseURL: "http://127.0.0.1:4111/v1", model: "support-brain" })`.
 *
 * BRAIN_PORT picks the port (default 4111; 0 takes any free one). It listens on 127.0.0.1 only:
 * put it behind your own authentication before you expose it.
 *
 * A turn that fails reaches Curb as a failure: an error status when nothing was sent yet, and an
 * error event followed by a dropped connection when the reply had started. When Curb drops the
 * request (the caller interrupted, or it timed out), the Mastra run is aborted, so no further
 * model step or Mastra tool starts for a reply nobody hears.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setting } from "./env";
import { brains } from "./mastra";
import { runTurn, type BridgeEvent, type ChatRequest } from "./openai-bridge";

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** A request the bridge cannot read: answered with 400, since retrying it cannot help. */
class BadRequest extends Error {}

async function readJson(req: IncomingMessage): Promise<ChatRequest> {
  let body = "";
  for await (const chunk of req) body += chunk;
  let request: unknown;
  try {
    request = JSON.parse(body);
  } catch {
    throw new BadRequest("The request body is not JSON. Send an OpenAI chat completion request.");
  }
  if (typeof request !== "object" || request === null || typeof (request as ChatRequest).model !== "string") {
    throw new BadRequest('The request has no "model". Send an OpenAI chat completion request.');
  }
  return request as ChatRequest;
}

function toolCall(event: Extract<BridgeEvent, { type: "tool_call" }>) {
  return { id: event.id, type: "function", function: { name: event.name, arguments: JSON.stringify(event.args) } };
}

async function complete(req: IncomingMessage, res: ServerResponse, signal: AbortSignal) {
  const request = await readJson(req);
  const brain = brains[request.model];
  if (!brain) {
    send(res, 404, { error: { message: `No Mastra agent "${request.model}". This bridge serves: ${Object.keys(brains).join(", ")}.` } });
    return;
  }
  const id = `chatcmpl-${Date.now()}`;
  const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: request.model };

  if (request.stream) {
    const write = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    let toolIndex = 0;
    for await (const event of runTurn(brain, request, signal)) {
      // The status goes out with the first event, so a turn that fails before it gets an error status.
      if (!res.headersSent) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        write({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
      }
      if (event.type === "text") {
        write({ ...base, choices: [{ index: 0, delta: { content: event.text }, finish_reason: null }] });
      } else if (event.type === "tool_call") {
        write({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: toolIndex++, ...toolCall(event) }] }, finish_reason: null }] });
      } else {
        write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: event.reason }] });
        if (request.stream_options?.include_usage) write({ ...base, choices: [], usage: event.usage });
      }
    }
    if (!signal.aborted) res.end("data: [DONE]\n\n");
    return;
  }

  let content = "";
  const toolCalls: unknown[] = [];
  let finish: { reason: string; usage: unknown } = { reason: "stop", usage: undefined };
  for await (const event of runTurn(brain, request, signal)) {
    if (event.type === "text") content += event.text;
    else if (event.type === "tool_call") toolCalls.push(toolCall(event));
    else finish = event;
  }
  if (signal.aborted) return;
  send(res, 200, {
    ...base,
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: finish.reason }],
    usage: finish.usage,
  });
}

const server = createServer((req, res) => {
  if (req.method === "POST" && req.url?.replace(/\/+$/, "") === "/v1/chat/completions") {
    // The client went away before the reply was finished: stop the Mastra run.
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    complete(req, res, controller.signal).catch((error: unknown) => {
      if (controller.signal.aborted) return; // nobody is listening, and nothing failed
      const message = error instanceof Error ? error.message : String(error);
      if (!(error instanceof BadRequest)) console.error(`[brain] ${message}`);
      if (error instanceof BadRequest) {
        send(res, 400, { error: { message, type: "invalid_request_error" } });
      } else if (!res.headersSent) {
        send(res, 502, { error: { message, type: "bridge_error" } });
      } else {
        // The reply had started: say it failed, then drop the connection so it cannot pass for a whole reply.
        res.write(`data: ${JSON.stringify({ error: { message, type: "bridge_error" } })}\n\n`);
        res.destroy();
      }
    });
    return;
  }
  send(res, 404, { error: { message: "Only POST /v1/chat/completions is served here." } });
});

const portSetting = setting("BRAIN_PORT");
const port = portSetting === undefined ? 4111 : Number(portSetting);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`BRAIN_PORT is "${portSetting}", which is not a port. Set a number from 1 to 65535, 0 for any free port, or leave it empty for 4111.`);
  process.exit(78);
}
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  const actual = typeof address === "object" && address ? address.port : port;
  console.log(`Mastra brain listening on http://127.0.0.1:${actual}/v1 (agents: ${Object.keys(brains).join(", ")})`);
});
