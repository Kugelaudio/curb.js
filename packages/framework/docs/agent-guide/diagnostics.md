# Diagnostics

The framework's error surfaces are designed to be read by coding agents:
stable codes, exact locations, and a concrete fix on every finding. Trust
them: when a diagnostic and your intuition disagree, read the diagnostic
again.

## Where diagnostics appear

- `curb check`: run after every edit; exits 1 when errors exist. It
  type-checks every file under `src/` with the project's `tsconfig.json`
  (errors inside the framework's own source are not yours and are not
  shown), renders the whole agent with every skill loaded, and reads the
  source of every skill, including branches that are not rendered yet.
  Agent code runs through tsx, which does not check types, so a misspelled
  name in a tool's `onSubmit` otherwise fails only when the model calls
  the tool, in the middle of a call. It also reads every `*.scenario.ts`
  under `src/` and checks the skills and tools each one names against the
  agent (`SCENARIO_*`), and, when the project has an `mcp.tools.json`,
  compares it with what each MCP server it can reach lists now
  (`MCP_TOOLS_STALE`). A scenario file that does not load is printed as a
  note; `curb test` reports why.
- `curb dev` / `curb server`: all diagnostics are logged at
  startup (`console.warn` / `console.error`). After a save, `curb dev`
  reloads the agent and prints one line, which counts any errors.
- The preview's **Diagnostics** panel: same content, with per-row and
  copy-all buttons that emit the exact agent-readable format below. An
  agent whose modules do not load, or that does not render, shows its
  diagnostic in place of the preview until a save fixes it.
- `AgentAuthoringError`: thrown (not leaked into model context) when an
  authoring mistake makes compilation impossible, e.g. navigating to a
  non-existent skill. Its message is a formatted diagnostic.

Format:

```text
[AGENT_MISSING_SKILL_DESCRIPTION] WARNING: Skill link to "/member-portal" has no routing description…
Location: src/agent/agent.tsx
Fix: Add meta.description to the target skill or a description prop to the link.
```

`Location` is a file, `file:line` or `file:line:column`, relative to the
project root:

```text
[AGENT_TYPE_ERROR] ERROR: Cannot find name 'finsh'. Did you mean 'finish'? (TS2552)
Location: src/agent/claims/skill.tsx:13:9
Fix: Declare or import this name, or correct its spelling. Agent code runs without a type check, so this would fail only when the line runs, mid-call: in a tool handler, or in a branch that renders later.
```

## Codes

| Code | Severity | Meaning → fix |
|---|---|---|
| `AGENT_INVALID_ROUTE` | error | A `<Skill>` link points to a path with no `skill.tsx`. Create the skill folder or fix the path. |
| `AGENT_UNREACHABLE_SKILL` | warning | A `skill.tsx` exists but no link reaches it from the agent's `<Skills>` list, directly or through the skills that list reaches. Add it to the list or link it from a reachable skill, or delete it. |
| `AGENT_DUPLICATE_TOOL_NAME` | error | Two tools share a name; the model cannot address them. Rename one. |
| `AGENT_MISSING_SKILL_DESCRIPTION` | warning | A skill link has no routing description, so the model routes blind. Add `meta.description` on the target or `description` on the link. |
| `AGENT_POSSIBLY_LOCKED_BRANCH` | error / warning | Error: a branch is locked by a constant condition and can never render. Warning: a conditional branch has no apparent unlock mechanism. Add the unlock path, or unconditional fallback text telling the model how to unlock it. |
| `AGENT_CONTEXT_TOO_LARGE` | warning | One skill compiles to an oversized context. Split it into sub-skills or move prose into `context/` markdown loaded where needed. |
| `AGENT_AUTHORING_RENDER_FAILED` | error | The agent threw while loading or during the diagnostic render (which loads every skill). The message is the component's own error and the location is the line that threw, or the component that was rendering. Fix it first; other findings may be masked until the agent renders. "Maximum update depth exceeded" means something changes state every time it renders: call store actions from a tool's `onSubmit`, never while rendering. |
| `AGENT_TYPE_ERROR` | error | TypeScript rejects a line of the project's own code under `src/`, checked with its `tsconfig.json` plus Node's types (Curb depends on `@types/node`, so `process.env` in a tool is fine). Fix the line. `src/orchestration/` is not checked (see `AGENT_ORCHESTRATION_IGNORED`). At most 50 are listed per run. |
| `AGENT_TYPECHECK_UNAVAILABLE` | warning | TypeScript is not installed, so `src/` was not type-checked. Run `npm install --save-dev typescript`. |
| `AGENT_NODE_TYPES_MISSING` | warning | No `@types/node` could be found, so the check cannot type Node names such as `process` or `Buffer`; every use is in this one warning, never an error. The code runs. Run `npm install --save-dev @types/node` (for your editor, also add `"types": ["node"]` to `tsconfig.json`). |
| `AGENT_ENV_NOT_DECLARED` | warning | Your code under `src/` reads an environment variable (`process.env.NAME`, `process.env["NAME"]` or `const { NAME } = process.env`) that `.env.example` does not list, so whoever deploys the agent does not know to set it. The location is its first read. Add `NAME=` to `.env.example` with no value; a commented `# NAME=` line counts too. Whether it has a value is never a finding: the Configuration block of `curb check` shows that. |
| `AGENT_PROSE_JSX_TEXT` | warning | Prose in `<SystemPrompt>`, `<Instruction>` or `<Text>` spans several lines as JSX text. JSX joins those lines with spaces, so the paragraphs, lists and headings never reach the model. Write the prose as one template-literal child, ``<Instruction>{`…`}</Instruction>``; the fix shows the rewrite, and Curb removes the common indentation and keeps the line breaks. |
| `AGENT_LITERAL_DATE` | warning | A calendar date ("3. Oktober", "October 28", "2026-10-28") is written into text the model reads: the system prompt, an instruction, a text, a `<Text src>` document, a skill link's description, a tool's description or a field's `.describe()`, or a fixed `firstTurn: { say }` line. Curb tells the model today's date on every message, so a written date goes stale or misleads. Leave the date out, compute it in code or get it from a tool; keep it only when it never changes, such as a public holiday. Only a date written in `agent.tsx`, in the `skill.tsx` of the skill that shows it, or in the document is reported; a date your code computes while rendering never is. A format example (`e.g. 1990-02-28`, `Format: YYYY-MM-DD (1990-02-28)`) and a version such as `1.3.10` are not dates, and code comments and `defineAgent({ preview })` never reach the model. |
| `AGENT_ORCHESTRATION_IGNORED` | warning | `src/orchestration/` exists, but the framework runs the voice session on every route and does not use these files. Delete `src/orchestration/`; voice settings go on `<Agent>`. |
| `AGENT_CONVERSATION_STORE_SQLITE` | error | `KUGEL_CONVERSATIONS_DB` points at the SQLite file of an older Curb, which is not read. The server stops at startup and `curb dev` shows it in the preview. Point the variable at a new file, or unset it ([The preview](./preview.md#recorded-conversations)) |
| `AGENT_VOICE_LANGUAGE_MISMATCH` | warning | The agent, or a skill whose `<Skill>` link sets `stt` or `tts`, listens in one language (an `stt` with a single `language` code) but its voice reads text with another's rules: the `tts` `language`, `"en"` when unset. The dates, numbers and amounts in its replies are read the other language's way, and a `kugelaudio.tts()` without `voice` picks its voice by that language too. Give the voice the language it listens in, e.g. `kugelaudio.tts({ language: "de" })`; the fix keeps your other options. An `stt` that lists several languages to detect among (`"de,en"`) is not checked. |
| `AGENT_VOICE_NOT_FOUND` | error | `curb check` asked KugelAudio for a voice id the agent sets (`kugelaudio.tts({ voice })`, at the agent or on a `<Skill>` link) and it has no such voice for this project: every reply would be silent. Run `npx curb voices --language <code>` and set one of the ids it lists, or remove `voice` to use the default voice of `language`. Checked only with KugelAudio access (`npx curb login` or `KUGELAUDIO_API_KEY`); a lookup that gets no answer is printed as a note, not an error. |
| `AGENT_S2S_SPEECH_PROVIDER_IGNORED` | warning | `<Agent>` or a `<Skill>` link sets `stt` or `tts` on an agent with `<Agent s2s>`. The model hears and speaks by itself, so a call uses neither. Remove them. |
| `AGENT_MODEL_ALWAYS_THINKS` | warning | `<Agent>` or a `<Skill>` link sets a Claude model that cannot turn thinking off: Claude Opus 5.5 or 5.6, Claude Sonnet 5.6, or any Claude Fable 5 or Mythos 5 version. Curb asks it for the lowest effort, but it can still think before it answers, which a caller hears as a pause. Use a model that can turn thinking off, such as `anthropic("claude-haiku-5-5")`, or keep it if the pause is acceptable: the agent runs either way. |
| `AGENT_TURN_TAKING_CONFLICT` | error | The agent, or a skill whose `<Skill>` link sets `stt`, listens with a speech-to-text that cannot run with `defineAgent({ turnTaking: { endOfTurn } })`: `kugelaudio.turn()` with another provider's `stt`, or with a `kugelaudio.stt()` that sets `turnDetection` or `turnDetectionLevel` a second time; `"pause"` with a `kugelaudio.stt()` that sets either, which would do nothing. The agent does not start, so a skill's conflict never surfaces in the middle of a call. Drop the option the message names, or change `endOfTurn`. |
| `AGENT_INVALID_AUTHORING_PROP` | error | A framework component received an invalid prop (wrong shape/type), or `defineAgent` an option it cannot use (a time zone that does not exist, `goals` or `experiments` outside their limits). Follow the message, which names every problem; the props are validated exactly. |
| `AGENT_HOOK_NOT_A_FUNCTION` | error | `afterCall` or `afterEvaluation` in `defineAgent` is not a function, so nothing could ever run it. Pass a function that takes `(call, event)`, or delete the option. |
| `SKILL_INFO_MISSING` | warning | A skill opened while the call's info lacked a key its `meta.info` requires, or held one that does not fit its schema. A real call logs it and opens the skill anyway, the key reading `undefined`; in a test (`curb test`, `startCall`) the turn fails with it. Set the key before the skill opens: the host's `set_info`, `updateInfo`, or `start.info` in a scenario. Keys `meta.info` does not name are never checked, and only the info's own keys are read, so a key named `constructor` is missing until set. A schema with an async refinement or transform cannot be checked as the skill opens: its key is reported too and reads `undefined`, and a lookup it starts that fails is caught, never left to end the process; check such a value in a tool instead. The message names the key, the kind of value and why it failed, never the value itself. |
| `AGENT_HOOK_NOT_DECLARED` | error | `curb hook` or `runHook` asked for a hook the agent does not declare. Add the function to `defineAgent`, or name the hook it has. |
| `AGENT_GOAL_TOOL_NOT_DECLARED` | warning | A goal in `defineAgent({ goals })` is reached when the agent runs a tool (`{ tool: "book_slot" }`), but no `<Tool>` in the agent or its skills has that name, so no call can reach it. The fix lists the agent's tools: name one of them, or rename the tool the goal means. A tool an MCP server provides is not checked; keep such a goal. |
| `AGENT_SCAFFOLD_PLACEHOLDER` | error | A value the scaffolder was supposed to substitute is still a placeholder, like `anthropic("{{AGENT_MODEL}}")` in `<Agent llm>`. `npm create curb.js` fills these in; a project copied out of `templates/default` keeps them. Replace it with a real value: nothing downstream can, and the model id is passed to the provider verbatim. |
| `AGENT_HOME_SKILL_REMOVED` | error | A project from before the agent level. A conversation now starts at `src/agent/agent.tsx` with no skill loaded, so these leftovers do nothing; there is one error per leftover, naming its file. A `skill.tsx` next to `agent.tsx`: move its instructions into the `<SystemPrompt>` of `agent.tsx`, its tools into `<GlobalTools>` and its `<Skill>` links into the agent's `<Skills>` list (the fix names them), then delete the file. `defineAgent({ initialPath })`: delete the line. `<Skill path="/">`: delete the link. A `curb build` fails its render check on them too. |
| `AGENT_ROUTER_REMOVED` | warning | The app still renders `<AgentRouter>`, which renders nothing now: `<Agent>` renders every skill the conversation opens, so the skills keep working. Delete `<AgentRouter ... />` and its import, and the `path`, `loadedPaths` and `routes` props of the app component: `export function App() { ... }`. |
| `SCENARIO_UNKNOWN_SKILL` | error | A scenario names a skill the agent does not have: a path in `start.skills`, `opened()` or `notOpened()`, or a module in `start.skills` that is no skill of the agent. The run would fail before turn 1, or the check could never mean what it says. Name one of the agent's skills; importing the skill module (`import * as Billing from "./billing/skill.js"`) lets TypeScript check it. |
| `SCENARIO_UNKNOWN_TOOL` | error | A scenario fakes a tool, or checks one with `called()`, `notCalled()` or `calledInOrder()`, that no tool of the agent is named: the fake never stands in for a call, and `notCalled("lookup_ordr")` passes forever. Write the tool's name (the fix names the closest), or import its `defineTool` value and pass that. A tool rendered only once something happened in the call counts when the project's source writes its name. An MCP tool (`server__tool`) is checked against `mcp.tools.json`, and not at all without one. A name is read from what `expect` asks and from Curb's helpers written in the scenario's own `expect`, `expectRuns` and `fakes`; a helper of the file's own is not. |
| `SCENARIO_INFO_MISSING` | error | A scenario starts in a skill whose `meta.info` requires a key that `start.info` (with the scenario's `client` info and the experiment variants each of its runs gets, as `curb test` resolves them) does not give, or gives in a form the schema rejects. The run fails before turn 1. Add the key to `start.info`. |
| `INSTRUCTION_UNKNOWN_TOOL` | warning | Text the model reads (the system prompt, an instruction, a text or a `<Text src>` document) tells it to use a tool the agent does not have, as in "Call lookup_ordr before you answer": the model invents a call that fails or tells the caller it cannot help. Only a snake_case name asked for as a tool ("call", "use", "run", "the tool", "rufe", "nutze", or followed by "tool" or "()") and written in the file is reported; names of tools, tool fields and `meta.info` keys never are. Write the tool's name, or `{lookupOrder.name}` of its `defineTool` value so a rename follows. |
| `MCP_TOOLS_STALE` | warning | `mcp.tools.json` differs from what an MCP server of the agent lists now: a tool added, removed, or with another description or input schema, or a server the file does not hold. A hermetic test run offers the file's tools, so the tests pass against tools the agent no longer gets. Run `npx curb mcp snapshot`, check the tests, and commit the file. Compared only for servers `curb check` reaches within 10 seconds; one that is offline or needs a sign-in is skipped. |
| `CURB_OUTDATED` | warning | A newer stable Curb is on npm than the project installs, so features and fixes this guide describes may be missing. Run `npx curb upgrade`, which moves the `curb` dependency to the latest release and updates these docs in `node_modules/curb/docs/agent-guide/`, then `npx curb check` again. npm is asked at most every 6 hours (cached in `~/.cache/curb/`, an hour after a failed lookup, within 2 seconds); never in CI, with `CURB_NO_UPDATE_CHECK=1`, offline, or for a project that does not install Curb from npm. `curb deploy` and `curb info` print the same as one line. |

## Practical loop for a coding agent

1. After any change to `src/agent/`, run `curb check`.
2. Fix all errors, then warnings: warnings are almost always real routing or
   reachability problems, not style nits.
3. Converse: `curb say "<what a caller says>"` runs one turn headlessly and
   prints the reply, every tool call and the context it changed (see
   [Testing](./testing.md)). Confirm the model loads the intended skill
   for each topic and that locked tools stay invisible until unlocked. Keep the
   conversations that matter as `src/**/*.scenario.ts` and run them with
   `curb test`; boot `curb dev` to hear it.
4. When a tool call misbehaves, run `curb conversations` (it reads `.data/conversations.jsonl`), or
   your own store when `KUGEL_CONVERSATION_SINK` names one: every call is
   recorded with its exact input, result, and the context diff it caused. The
   server's startup log names the store in force.

## Next steps

- [Testing](./testing.md): `curb check`, `curb say` and `curb test`.
- [CLI](./cli.md): every command.
