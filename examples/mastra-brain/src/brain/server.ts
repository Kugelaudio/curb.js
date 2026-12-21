/**
 * `npm run brain`: serves the Mastra agents as an OpenAI-compatible endpoint, so the Curb agent
 * reaches them with `openaiCompatible({ baseURL: "http://127.0.0.1:4111/v1", model: "support-brain" })`.
 *
 * BRAIN_PORT picks the port (default 4111; 0 takes any free one). It listens on 127.0.0.1 only:
 * put it behind your own authentication before you expose it.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { brains } from "./mastra";
import { runTurn, type ChatRequest } from "./openai-bridge";

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<ChatRequest> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return JSON.parse(body) as ChatRequest;
}

async function complete(req: IncomingMessage, res: ServerResponse) {
  const request = await readJson(req);
  const brain = brains[request.model];
  if (!brain) {
    send(res, 404, { error: { message: `No Mastra agent "${request.model}". This bridge serves: ${Object.keys(brains).join(", ")}.` } });
    return;
  }
  const id = `chatcmpl-${Date.now()}`;
  const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: request.model };

  if (request.stream) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const write = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    write({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
    let toolIndex = 0;
    for await (const event of runTurn(brain, request)) {
      if (event.type === "text") {
        write({ ...base, choices: [{ index: 0, delta: { content: event.text }, finish_reason: null }] });
      } else if (event.type === "tool_call") {
        const call = { index: toolIndex++, id: event.id, type: "function", function: { name: event.name, arguments: JSON.stringify(event.args) } };
        write({ ...base, choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }] });
      } else {
        write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: event.reason }] });
        if (request.stream_options?.include_usage) write({ ...base, choices: [], usage: event.usage });
      }
    }
    res.end("data: [DONE]\n\n");
    return;
  }

  let content = "";
  const toolCalls: unknown[] = [];
  let finish: { reason: string; usage: unknown } = { reason: "stop", usage: undefined };
  for await (const event of runTurn(brain, request)) {
    if (event.type === "text") content += event.text;
    else if (event.type === "tool_call") toolCalls.push({ id: event.id, type: "function", function: { name: event.name, arguments: JSON.stringify(event.args) } });
    else finish = event;
  }
  send(res, 200, {
    ...base,
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: finish.reason }],
    usage: finish.usage,
  });
}

const server = createServer((req, res) => {
  if (req.method === "POST" && req.url?.replace(/\/+$/, "") === "/v1/chat/completions") {
    complete(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[brain] ${message}`);
      if (!res.headersSent) send(res, 502, { error: { message } });
      else res.end();
    });
    return;
  }
  send(res, 404, { error: { message: "Only POST /v1/chat/completions is served here." } });
});

const port = Number(process.env.BRAIN_PORT ?? 4111);
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  const actual = typeof address === "object" && address ? address.port : port;
  console.log(`Mastra brain listening on http://127.0.0.1:${actual}/v1 (agents: ${Object.keys(brains).join(", ")})`);
});
