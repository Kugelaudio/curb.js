// A scripted OpenAI-compatible chat completions server, so an example can hold a whole
// conversation in CI with no model and no key.
//
//   const llm = await startMockLlm([
//     { when: (request) => lastUser(request)?.includes("callback"), reply: { tool: { name: "book_callback", args: {...} } } },
//     { when: (request) => lastMessage(request)?.role === "tool", reply: { text: "Done." } },
//   ]);
//   ... point the agent at llm.url (".../v1") ...
//   llm.requests   // every request body it answered, in order
//   llm.headers    // the headers of each of those requests, in the same order
//   await llm.close();
//
// Each request is answered by the first rule whose `when` holds. A request no rule matches is
// answered with a reply that starts with UNSCRIPTED and recorded in `llm.unmatched`, so a scenario
// that checks what the agent said fails and the smoke test can name the request.
// Streams Server-Sent Events when the request asks for `stream`, and answers with one JSON body
// otherwise. Two more replies: `{ error: { status, message } }` answers with that HTTP error, and
// `{ hang: true }` never answers; when the client gives up, the request lands in `llm.abandoned`.

import { createServer } from "node:http";

/** The text of a message's content, whether a string or a list of parts. */
export function textOf(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => (typeof part === "string" ? part : (part?.text ?? ""))).join("");
  }
  return "";
}

/**
 * Whether a message is the agent's context rather than the conversation: Curb sends what the
 * agent renders as user messages wrapped in a tag, like <current_context>, after the last line.
 */
export function isContext(message) {
  return message?.role === "user" && /^\s*<[a-z_]+>/.test(textOf(message));
}

/** The conversation of a request: its messages without the system prompt and the context. */
export function conversationOf(request) {
  return (request.messages ?? []).filter((message) => message.role !== "system" && !isContext(message));
}

/** The last message of the conversation: the caller's line, or a tool result after a tool call. */
export function lastMessage(request) {
  return conversationOf(request).at(-1);
}

/** The text of the caller's last line, or "" when there is none. */
export function lastUser(request) {
  return textOf([...conversationOf(request)].reverse().find((message) => message.role === "user"));
}

/** The agent's context as the request carries it: every context message, joined. */
export function contextOf(request) {
  return (request.messages ?? []).filter(isContext).map(textOf).join("\n");
}

/** The names of the tools a request offers. */
export function toolNames(request) {
  return (request.tools ?? []).map((tool) => tool.function?.name).filter(Boolean);
}

/** The system prompt of a request, all system messages joined. */
export function systemOf(request) {
  return (request.messages ?? []).filter((message) => message.role === "system").map(textOf).join("\n");
}

function chunk(id, model, delta, finishReason = null) {
  return { id, object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason: finishReason }] };
}

export async function startMockLlm(rules) {
  const requests = [];
  const headers = [];
  const unmatched = [];
  const abandoned = [];
  let calls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `mock LLM serves POST /v1/chat/completions, not ${req.method} ${req.url}` } }));
      return;
    }
    let request;
    try {
      request = JSON.parse(body);
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "body is not JSON" } }));
      return;
    }
    requests.push(request);
    headers.push(req.headers);
    const rule = rules.find((candidate) => candidate.when(request));
    let reply = rule?.reply;
    if (typeof reply === "function") reply = reply(request);
    if (!reply) {
      unmatched.push(request);
      reply = { text: `UNSCRIPTED reply to: ${lastUser(request).slice(0, 80)}` };
    }
    if (reply.error) {
      res.writeHead(reply.error.status ?? 500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: reply.error.message ?? "scripted failure", type: "invalid_request_error" } }));
      return;
    }
    if (reply.hang) {
      res.on("close", () => abandoned.push(request));
      return;
    }
    const id = `mock-${++calls}`;
    const model = request.model ?? "mock";
    const toolCalls = reply.tool
      ? [{ index: 0, id: `call_${calls}`, type: "function", function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args ?? {}) } }]
      : null;
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    if (!request.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id,
          object: "chat.completion",
          created: 0,
          model,
          choices: [
            {
              index: 0,
              message: toolCalls
                ? { role: "assistant", content: null, tool_calls: toolCalls.map(({ index: _index, ...call }) => call) }
                : { role: "assistant", content: reply.text },
              finish_reason: toolCalls ? "tool_calls" : "stop",
            },
          ],
          usage,
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (value) => res.write(`data: ${JSON.stringify(value)}\n\n`);
    if (toolCalls) {
      send(chunk(id, model, { role: "assistant", tool_calls: toolCalls }));
      send(chunk(id, model, {}, "tool_calls"));
    } else {
      // Two pieces, so the reader really streams.
      const text = String(reply.text);
      const half = Math.ceil(text.length / 2);
      send(chunk(id, model, { role: "assistant", content: text.slice(0, half) }));
      send(chunk(id, model, { content: text.slice(half) }));
      send(chunk(id, model, {}, "stop"));
    }
    if (request.stream_options?.include_usage) send({ id, object: "chat.completion.chunk", created: 0, model, choices: [], usage });
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    headers,
    unmatched,
    abandoned,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
