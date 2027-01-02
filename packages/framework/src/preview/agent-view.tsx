import { useState } from "react";
import { Badge } from "@/components/ui/badge.js";
import type { AgentChatMessage } from "../llm/types.js";
import type { ReadPage } from "../server/protocol.js";
import type { CompiledContext, LoadedSkill } from "../types.js";

/**
 * What the agent has in view, and what entered it since the caller's last message: the
 * Context tab marks those skills, tools and instructions "New" until the next message.
 */

/** What the model has in view: the skills in its context, the tools it can call and the
 * instructions it reads. */
export type AgentViewSnapshot = {
  skills: readonly string[];
  tools: readonly string[];
  instructions: string;
  /** Skills it has a link to. */
  links: readonly string[];
};

/** What entered the agent's view since the caller's last message. */
export type NewSinceLastMessage = {
  /** Skills the agent read since then, oldest first. */
  skills: readonly LoadedSkill[];
  /** Tools it can call now that it could not call then. */
  tools: readonly string[];
  /** Its instructions read differently now. */
  instructions: boolean;
  /** Skills it can open now that it had no link to then. */
  links: readonly string[];
};

/** The framework's own tools (read_skill, skip_turn, end_call) are plumbing, not
 * something the author wrote, so they never count as new. */
function authoredToolNames(context: CompiledContext): string[] {
  return [...new Set(context.tools.filter((tool) => tool.scope !== "runtime").map((tool) => tool.name))];
}

export function agentViewSnapshot(context: CompiledContext | null): AgentViewSnapshot {
  if (!context) return { skills: [], tools: [], instructions: "", links: [] };
  return {
    skills: context.loadedSkills.map((skill) => skill.path),
    tools: authoredToolNames(context),
    instructions: context.systemPrompt ?? "",
    links: context.links.map((link) => link.to),
  };
}

export function newSince(before: AgentViewSnapshot, context: CompiledContext): NewSinceLastMessage {
  const skills = new Set(before.skills);
  const tools = new Set(before.tools);
  return {
    skills: context.loadedSkills.filter((skill) => !skills.has(skill.path)),
    tools: authoredToolNames(context).filter((name) => !tools.has(name)),
    instructions: (context.systemPrompt ?? "") !== before.instructions,
    links: context.links.map((link) => link.to).filter((path) => !before.links.includes(path)),
  };
}

/** Messages the caller typed or said: not tool results, context events or framework input. */
export function callerMessageCount(messages: readonly AgentChatMessage[]): number {
  return messages.filter((message) => message.role === "user" && !message.kind).length;
}

/** The agent's view as it was when the caller's last message arrived. */
export type BeforePicture = { count: number; conversationId: string | null; view: AgentViewSnapshot };

/**
 * Kept while the caller's message count and the conversation stay the same, so what
 * the turn loads shows as new; retaken when either changes. It is taken in the render
 * that first shows the message, and the server publishes the caller's message before
 * the model runs, so everything the turn loads arrives after it.
 */
export function beforePicture(
  previous: BeforePicture | null,
  messages: readonly AgentChatMessage[],
  context: CompiledContext | null,
  conversationId: string | null,
): BeforePicture {
  const count = callerMessageCount(messages);
  if (previous && previous.count === count && previous.conversationId === conversationId) return previous;
  return { count, conversationId, view: agentViewSnapshot(context) };
}

/** What entered the agent's view since the caller's last message, or null while the
 * caller has said nothing in this conversation. */
export function useNewSinceLastMessage(
  messages: readonly AgentChatMessage[],
  context: CompiledContext | null,
  conversationId: string | null,
): NewSinceLastMessage | null {
  const [before, setBefore] = useState(() => beforePicture(null, messages, context, conversationId));
  const current = beforePicture(before, messages, context, conversationId);
  // Adjusting state while rendering, React's pattern for state that resets when an
  // input changes: this render already compares against the new picture.
  if (current !== before) setBefore(current);
  if (current.count === 0 || !context) return null;
  return newSince(current.view, context);
}

/** The skill page the panel shows, and whether it is the conversation's own. */
export type SkillPage = {
  context: CompiledContext;
  /** The page is the conversation's own, as the agent has it now. */
  showsLive: boolean;
  /** Tools on the live page that a test run cannot show: runs go to the preview's copy, where
   * the tool is still locked or its block stands somewhere else. */
  untryable: ReadonlySet<string>;
};

/** The conversation's own page of a skill: the one the agent is on, or one it read earlier.
 * Null when the agent does not have the skill. */
export function livePage(
  live: CompiledContext,
  readPages: Readonly<Record<string, ReadPage>>,
  path: string,
): CompiledContext | null {
  if (path === live.path) return live;
  const read = Object.hasOwn(readPages, path) ? readPages[path] : undefined;
  return read ? { ...live, path, title: read.title, blocks: read.blocks } : null;
}

/**
 * Which compile a skill page shows. A skill the agent has comes from the conversation
 * itself (`live`), so a finished procedure shows as finished. Any other skill, and one the
 * viewer tried a tool on, comes from the preview's copy (`copy`), the runtime that browsing
 * and test runs use so they never touch the conversation. Null until that copy arrives.
 */
export function skillPage(live: CompiledContext | null, copy: CompiledContext | null, tested: boolean): SkillPage | null {
  if (!live || tested) return copy && { context: copy, showsLive: false, untryable: new Set() };
  const copied = copy?.path === live.path ? copy : null;
  const copyTools = copied && new Set(copied.tools.map((tool) => tool.name));
  const copyBlocks = new Set(copied?.blocks.map((block) => JSON.stringify(block)));
  return {
    context: live,
    showsLive: true,
    untryable: new Set([
      ...live.tools.map((tool) => tool.name).filter((name) => copyTools && !copyTools.has(name)),
      // A block's own button acts on the copy, so it only belongs on a block the copy has too.
      ...live.blocks.flatMap((block) =>
        block.type === "block" && !copyBlocks.has(JSON.stringify(block)) ? (block.claimedTools ?? []) : [],
      ),
    ]),
  };
}

export function NewBadge() {
  return (
    <Badge variant="secondary" className="h-5 px-2 text-[0.72rem]" title="New since your last message">
      New
    </Badge>
  );
}
