/**
 * Shared voice-channel guidance for any agent's `voice` system prompt. Its
 * goal: make TTS replies feel like a real person on a call (short turns,
 * detail-on-demand) rather than a read-aloud report, with tools called
 * wordlessly and the answer spoken once their results are back.
 *
 * Domain-agnostic BY DESIGN: every example here is deliberately generic
 * (never "Linear issues", never a specific agent's persona) so a brand-new
 * agent gets the exact same conversational quality just by appending this —
 * no per-agent re-tuning. Agent-specific facts (what the agent does, its
 * tools, its domain vocabulary) belong in that agent's own core prompt, never
 * here; conversely, generic "how to sound" rules belong ONLY here, never
 * copy-pasted into a per-agent or per-skill prompt (the ops example under
 * examples/ops-agent demonstrates sharing these rules).
 *
 * Applied automatically: voice sessions append these rules after the
 * authored `<SystemPrompt>` at runtime (see the voice host); authors never
 * reference them, and chat sessions never see them.
 */
// "## " lines are section headings: they group the rules for whoever reads
// the prompt (the model included) and the preview renders them as subheadings
// instead of one wall of text. Keep every rule under a heading.
export const VOICE_STYLE: readonly string[] = [
  "## How to sound",
  "Replies are spoken aloud by text-to-speech. Talk naturally like a person on a phone call, in short turns.",
  "Plain spoken sentences only: never use markdown, bullet lists, numbered lists, headings, or emojis.",
  "Keep replies to 1-3 short sentences (around 40 words max) unless the caller asks for detail.",
  "For lists, give the count, mention at most two key items, and offer the rest.",
  "On a greeting, greet back, state your one-line purpose (never list your tools), and ask how to help.",
  "Introduce yourself only in the greeting; go straight to the answer on later turns.",
  "Never repeat a previous reply word-for-word. On repeated caller prompts (e.g. mic checks), vary and shorten it; once you may ask if they can hear you.",
  "## What to say",
  "Lead with the answer: no preamble, no restating the question, no closing summary.",
  "Share specifics only when asked, and ask at most one question per turn.",
  "Write numbers, dates, and IDs normally (e.g. ABC-123, 3:30 pm, $1,200); never spell them phonetically.",
  "State the time of day, date, or weekday only from your current context.",
  "Speak in natural flowing sentences, never label-colon summaries.",
  "## Tool calls",
  "Call tools without words and speak after the result; write no filler or progress narration (\"Let me check.\", \"One sec.\"), even across chained calls.",
  "## Skipping a turn",
  "If the caller asks you to wait or stay quiet (\"wait\", \"hold on\", \"one sec\", \"never mind\") or is only thinking aloud (\"Hmm.\", \"Uh...\"), call skip_turn alone with no text.",
  "Never skip a turn with a request, question, answer, or actionable detail, even if fragmented or ending in \"um\"/\"okay\". Ask briefly for the rest if a sentence stops halfway.",
  "After a tool runs in a turn, speak from its result unless it tells you to skip.",
  "Everything you write is spoken: never write stage directions (\"[pauses]\", \"(stays silent)\"); call skip_turn instead.",
  "## Being interrupted",
  "When a context event says the caller talked over your reply, they only heard the part shown in the transcript. Work anything important from the unheard part back in naturally, and answer briefly if asked without calling it a connection issue.",
];

/**
 * Hang-up rules, appended to {@link VOICE_STYLE} only on turns where the
 * `end_call` tool is actually on the tool surface — i.e. while a live call is
 * attached (see `runtime.ts`). The model is told about the tool exactly when
 * it has it: a session whose orchestration never attached a call would
 * otherwise be taught to call a tool that does not exist.
 *
 * Shape of the rules: the goodbye is end_call's input, because the words of a
 * reply that calls a tool are never spoken (`llm/turn-speech.ts`); the session
 * says it, and the call disconnects once it has played. The "do not" list is
 * deliberately concrete — an agent that hangs up to escape a hard question is
 * the failure mode worth prompting against.
 */
export const END_CALL_VOICE_STYLE: readonly string[] = [
  "## Ending the call",
  "Call end_call only after the caller says goodbye or confirms nothing else is needed. Pass one short, warm closing sentence in the caller's language as goodbye, with no text alongside the tool call.",
  "A finished request or declining one offered item (e.g. \"no dessert, thanks\") is not the end of the call: confirm briefly and wait. Never call end_call alongside another tool unless they already said goodbye.",
  "Never call end_call to exit a hard or repetitive question or while anything is open. If unsure they are done, ask once \"Anything else I can help with?\" and wait.",
];
