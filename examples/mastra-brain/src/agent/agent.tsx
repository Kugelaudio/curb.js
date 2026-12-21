import { Agent, SystemPrompt, defineAgent } from "curb";
import { openai, openaiCompatible } from "curb/providers";

/**
 * The agent's model is a Mastra agent, served by `npm run brain` as an OpenAI-compatible endpoint.
 * Curb still owns the call: the voice, the turn-taking, its own tools (here the built-in end_call)
 * and the transcript. Mastra owns the reasoning and its tools.
 */
const brain = openaiCompatible({
  baseURL: process.env.BRAIN_URL?.trim() || "http://127.0.0.1:4111/v1",
  model: "support-brain",
});

export function App() {
  return (
    <Agent llm={brain} stt={openai.stt({ language: "en" })} tts={openai.tts({ voice: "alloy" })}>
      <SystemPrompt>{`
        You answer the phone for Example Shop. Help callers with their orders.
        Keep replies short: they are spoken. When the caller is done and says goodbye, end the call.
      `}</SystemPrompt>
    </Agent>
  );
}

export const agent = defineAgent({
  app: App,
  firstTurn: { say: "Example Shop, how can I help?" },
});
