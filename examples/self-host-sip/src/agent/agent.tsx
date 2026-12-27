import { Agent, GlobalTools, SystemPrompt, Text, Tool, TransferCallTool, defineAgent, useCall, useCaller, z } from "curb";
import { openai, openaiCompatible } from "curb/providers";

/**
 * The model runs on any OpenAI-compatible endpoint: OpenAI itself, or a server you run
 * (vLLM, Ollama, LiteLLM). Its key, when it needs one, is AGENT_LLM_API_KEY, else OPENAI_API_KEY.
 */
const llm = openaiCompatible({
  baseURL: process.env.LLM_BASE_URL?.trim() || "https://api.openai.com/v1",
  model: process.env.LLM_MODEL?.trim() || "gpt-4.1-mini",
});

/** Where callback requests go. Replace it with your ticket system or inbox. */
async function recordCallback(request: { name: string; phone: string; reason: string }) {
  console.log(`[front-desk] callback for ${request.name} on ${request.phone}: ${request.reason}`);
}

/**
 * The number of a colleague who takes calls. Set it when `npm run handover` runs beside the worker
 * and lists the number in HANDOVER_ALLOWED_TARGETS; without it the agent offers callbacks only.
 */
const colleague = process.env.HANDOVER_TARGET?.trim();

/** What the phone line says about this call, as lines in the context. */
function PhoneLine() {
  const { onPhone, agentNumber } = useCall();
  const { phoneNumber, phoneNumberWithheld } = useCaller();
  if (!onPhone) return <Text>This is not a phone call: ask for a number to call back on.</Text>;
  return (
    <>
      <Text>The caller is on the phone: keep every answer to one or two short sentences.</Text>
      {agentNumber ? <Text>{`They dialled ${agentNumber}.`}</Text> : null}
      {phoneNumber ? (
        <Text>{`They are calling from ${phoneNumber}: offer that number for a callback, and ask only if they want another.`}</Text>
      ) : null}
      {phoneNumberWithheld ? <Text>They withheld their number: ask for one before you book a callback.</Text> : null}
    </>
  );
}

function CallbackTool() {
  const { phoneNumber } = useCaller();
  return (
    <Tool
      name="book_callback"
      description="Book a callback once you know the caller's name, the number to call and what it is about."
      schema={z.object({
        name: z.string().describe("The caller's name"),
        phone: z.string().describe("The number to call back, in international format"),
        reason: z.string().describe("What the callback is about, in a few words"),
      })}
      tryWith={{ name: "Sam Example", phone: phoneNumber ?? "+15550100", reason: "a question about opening hours" }}
      onSubmit={async (request) => {
        await recordCallback(request);
        return { ok: true, message: `Callback booked for ${request.name} on ${request.phone}.` };
      }}
    />
  );
}

export function App() {
  return (
    <Agent llm={llm} stt={openai.stt({ language: "en" })} tts={openai.tts({ voice: "alloy" })}>
      <SystemPrompt>{`
        You answer the phone for Example Practice, a small clinic open Monday to Friday, 8:00 to 18:00.
        You cannot book appointments yourself: take a callback request instead, and say the
        front desk calls back within one working day.
        When the caller has what they need and says goodbye, end the call with a short goodbye.
      `}</SystemPrompt>
      <PhoneLine />
      <GlobalTools>
        <CallbackTool />
        {colleague ? (
          <TransferCallTool
            to={colleague}
            description="Put the caller through to the front desk when they ask for a person. If nobody can take the call, offer a callback."
            warm
          />
        ) : null}
      </GlobalTools>
    </Agent>
  );
}

export const agent = defineAgent({
  app: App,
  firstTurn: { say: "Example Practice, how can I help?" },
});
