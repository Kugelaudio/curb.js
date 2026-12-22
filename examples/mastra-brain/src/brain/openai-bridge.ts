/**
 * Translates between Curb's OpenAI-compatible chat requests and a Mastra agent.
 *
 * Curb sends the whole turn as a chat completions request: its system prompt, the agent's
 * rendered context, the conversation and the tools the agent offers right now. The bridge hands
 * the messages to Mastra and the Curb tools as Mastra client tools. Mastra runs its own tools in
 * its loop; when the model calls a Curb tool, Mastra stops and the bridge returns that call to
 * Curb, which runs it (with its confirmations, limits and transcript) and sends the next request.
 */
import type { Agent } from "@mastra/core/agent";
import { z } from "zod";

type Json = Record<string, unknown>;

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | Array<{ type: "text"; text: string }> | null;
  tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: Array<{ type: "function"; function: { name: string; description?: string; parameters?: Json } }>;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
}

// A message's words: a string, or text parts that each carry their text.
const content = z.union([z.string(), z.array(z.looseObject({ type: z.literal("text"), text: z.string() })).min(1)]);
const toolCall = z.looseObject({ id: z.string(), function: z.looseObject({ name: z.string().min(1), arguments: z.string() }) });
const chatRequest = z.looseObject({
  model: z.string().min(1),
  messages: z
    .array(
      z.discriminatedUnion("role", [
        z.looseObject({ role: z.enum(["system", "user"]), content }),
        z
          .looseObject({ role: z.literal("assistant"), content: content.nullable().optional(), tool_calls: z.array(toolCall).optional() })
          // Only a turn that calls tools may leave its words out.
          .refine((message) => message.content != null || (message.tool_calls?.length ?? 0) > 0, {
            message: "an assistant message needs content or at least one tool call",
            path: ["content"],
          }),
        z.looseObject({ role: z.literal("tool"), content, tool_call_id: z.string() }),
      ]),
    )
    .min(1),
  tools: z
    .array(
      z.looseObject({
        type: z.literal("function"),
        function: z.looseObject({
          name: z.string().min(1),
          description: z.string().optional(),
          // OpenAI function parameters are an object schema; each property is a schema object.
          parameters: z.looseObject({ type: z.literal("object"), properties: z.record(z.string(), z.record(z.string(), z.unknown())).optional() }).optional(),
        }),
      }),
    )
    .optional(),
  stream: z.boolean().optional(),
  stream_options: z.looseObject({ include_usage: z.boolean().optional() }).optional(),
});

/**
 * The request as the bridge reads it, or an error naming the first field that is missing or of the
 * wrong shape. Each tool's parameters are converted here too, so a request that cannot run fails
 * before any model is called.
 */
export function parseChatRequest(value: unknown): { ok: true; request: ChatRequest } | { ok: false; error: string } {
  const result = chatRequest.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue.path.length > 0 ? issue.path.join(".") : "the request";
    return { ok: false, error: `${where}: ${issue.message}` };
  }
  const request = result.data as ChatRequest;
  for (const [index, { function: tool }] of (request.tools ?? []).entries()) {
    try {
      toClientTools([{ type: "function", function: tool }]);
    } catch {
      return { ok: false, error: `tools.${index}.function.parameters: not a JSON schema the bridge can use` };
    }
  }
  return { ok: true, request };
}

/** One piece of the answer, in the order the model produced it. */
export type BridgeEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; args: unknown }
  | { type: "finish"; reason: "stop" | "tool_calls"; usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } };

function text(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => part.text ?? "").join("");
}

function parseArguments(value: string): unknown {
  try {
    return JSON.parse(value || "{}");
  } catch {
    return {};
  }
}

/** Curb's OpenAI messages as the AI SDK messages Mastra takes. */
export function toModelMessages(messages: ChatMessage[]) {
  const toolNames = new Map<string, string>();
  return messages.map((message) => {
    switch (message.role) {
      case "system":
      case "user":
        return { role: message.role, content: text(message.content) };
      case "assistant": {
        const parts: Json[] = [];
        const said = text(message.content);
        if (said) parts.push({ type: "text", text: said });
        for (const call of message.tool_calls ?? []) {
          toolNames.set(call.id, call.function.name);
          parts.push({ type: "tool-call", toolCallId: call.id, toolName: call.function.name, input: parseArguments(call.function.arguments) });
        }
        return { role: "assistant", content: parts };
      }
      case "tool": {
        const id = message.tool_call_id ?? "";
        return {
          role: "tool",
          content: [{ type: "tool-result", toolCallId: id, toolName: toolNames.get(id) ?? "unknown", output: { type: "text", value: text(message.content) } }],
        };
      }
    }
  });
}

/** Curb's tools as Mastra client tools: Mastra stops its loop when the model calls one. */
export function toClientTools(tools: ChatRequest["tools"]) {
  const clientTools: Record<string, { id: string; description: string; inputSchema: z.ZodType }> = {};
  for (const { function: tool } of tools ?? []) {
    const schema = (tool.parameters ?? { type: "object", properties: {} }) as Parameters<typeof z.fromJSONSchema>[0];
    clientTools[tool.name] = { id: tool.name, description: tool.description ?? "", inputSchema: z.fromJSONSchema(schema) };
  }
  return clientTools;
}

interface StreamChunk {
  type: string;
  payload?: { text?: string; toolCallId?: string; toolName?: string; args?: unknown; output?: { usage?: Usage } };
}
interface Usage {
  inputTokens?: number;
  outputTokens?: number;
}

/**
 * Runs one Curb turn on a Mastra agent and yields its text and the Curb tool calls it ends on.
 * Aborting `signal` stops the Mastra run: no further model step or Mastra tool starts, and the
 * generator ends without a finish event.
 */
export async function* runTurn(agent: Agent, request: ChatRequest, signal?: AbortSignal): AsyncGenerator<BridgeEvent> {
  const clientTools = toClientTools(request.tools);
  // The cast keeps this file independent of the exact message types of the AI SDK version Mastra pins.
  const stream = await agent.stream(toModelMessages(request.messages) as Parameters<Agent["stream"]>[0], {
    clientTools,
    maxSteps: 8,
    abortSignal: signal,
  });
  let calledCurb = false;
  let usage: Usage = {};
  for await (const chunk of stream.fullStream as AsyncIterable<StreamChunk>) {
    if (signal?.aborted) return;
    const payload = chunk.payload ?? {};
    if (chunk.type === "text-delta" && payload.text) {
      yield { type: "text", text: payload.text };
    } else if (chunk.type === "tool-call" && payload.toolName && payload.toolName in clientTools) {
      calledCurb = true;
      yield { type: "tool_call", id: payload.toolCallId ?? `call_${Date.now()}`, name: payload.toolName, args: payload.args ?? {} };
    } else if (chunk.type === "error") {
      throw new Error(`Mastra stream error: ${JSON.stringify(chunk.payload).slice(0, 300)}`);
    } else if (chunk.type === "finish") {
      usage = payload.output?.usage ?? usage;
    }
  }
  if (signal?.aborted) return;
  const prompt = usage.inputTokens ?? 0;
  const completion = usage.outputTokens ?? 0;
  yield {
    type: "finish",
    reason: calledCurb ? "tool_calls" : "stop",
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
  };
}
