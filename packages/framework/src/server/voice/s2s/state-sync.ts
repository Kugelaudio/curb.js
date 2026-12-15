/**
 * What the speech-to-speech model knows of the agent's context, kept up to date through the call.
 *
 * The model's instructions are fixed once its session starts. They hold the agent's root as it
 * rendered then; a tool that changes a `<Text>`, or a skill that opens, changes what is true
 * afterwards. After each back-office turn the model gets that change as silent context, so it
 * answers the caller's next question about it without another hand-over.
 */

import type { AgentSiteRuntime } from "../../../runtime.js";
import { appendPieces, type VoiceBackChannel } from "./back-office.js";
import { rootContext, stateUpdate, voiceInstructions } from "./instructions.js";

/** The agent level, beside the loaded skills' paths. */
const ROOT = "";

export function createStateSync(options: { runtime: () => AgentSiteRuntime; voice: () => VoiceBackChannel | null }) {
  /** What the model was told, by where it renders. A skill that closed keeps its entry: the model
   * still knows it, and closing made none of it untrue. */
  const told = new Map<string, string[]>();

  /** The root's rules and facts, and each open skill's own facts (it compiles with the root around
   * it). A skill's `<Instruction>` stays with `llm`, which runs the skill. */
  const current = (runtime: AgentSiteRuntime): Map<string, string[]> => {
    const root = rootContext(runtime);
    const known = new Map([[ROOT, root]]);
    for (const { path } of runtime.snapshot().context.loadedSkills) {
      known.set(path, runtime.isolatedContext(path).content.filter((line) => !root.includes(line)));
    }
    return known;
  };

  return {
    /** The instructions the model's session starts with. */
    start(): string {
      const runtime = options.runtime();
      const root = rootContext(runtime);
      told.set(ROOT, root);
      return voiceInstructions(runtime, root);
    },
    /** Tells the model what changed since. Does nothing on a model with no silent context. */
    sync(): void {
      const voice = options.voice();
      if (!voice?.appendThinking || !told.has(ROOT)) return;
      const runtime = options.runtime();
      const added: string[] = [];
      const removed: string[] = [];
      for (const [path, lines] of current(runtime)) {
        const before = told.get(path) ?? [];
        added.push(...lines.filter((line) => !before.includes(line)));
        removed.push(...before.filter((line) => !lines.includes(line)));
        told.set(path, lines);
      }
      if (added.length === 0 && removed.length === 0) return;
      for (const piece of appendPieces(stateUpdate(runtime, { added, removed }))) voice.appendThinking(piece, { delegationId: null });
    },
  };
}
