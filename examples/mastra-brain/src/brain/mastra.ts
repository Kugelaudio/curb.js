/**
 * The Mastra agent that does the thinking. Its own tools (here, `lookup_order`) run inside Mastra;
 * the tools the Curb agent offers on a turn arrive with the request and go back to Curb to run.
 */
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { setting } from "./env";

/** Replace it with your order system. */
const ORDERS: Record<string, { status: string; eta: string }> = {
  "A-1001": { status: "shipped", eta: "Thursday" },
  "A-1002": { status: "being packed", eta: "next Monday" },
};

export const lookupOrder = createTool({
  id: "lookup_order",
  description: "Look up an order by its number, like A-1001: its status and when it arrives.",
  inputSchema: z.object({ orderNumber: z.string().describe("The order number, like A-1001") }),
  execute: async ({ orderNumber }) => {
    const order = ORDERS[orderNumber.trim().toUpperCase()];
    return order ? { found: true, orderNumber, ...order } : { found: false, orderNumber };
  },
});

/** The model Mastra calls: any OpenAI-compatible endpoint. */
const provider = createOpenAICompatible({
  name: "brain-model",
  baseURL: setting("MASTRA_MODEL_BASE_URL") ?? "https://api.openai.com/v1",
  apiKey: setting("MASTRA_MODEL_API_KEY") ?? setting("OPENAI_API_KEY"),
  includeUsage: true,
});

export const supportBrain = new Agent({
  id: "support-brain",
  name: "support-brain",
  instructions: "You know the shop's orders. Look an order up before you say anything about it.",
  model: provider.chatModel(setting("MASTRA_MODEL") ?? "gpt-4.1-mini"),
  tools: { lookup_order: lookupOrder },
});

/** The Mastra agents the bridge serves, by the model name the Curb agent asks for. */
export const brains: Record<string, Agent> = { "support-brain": supportBrain };
