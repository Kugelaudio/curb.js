import { ChevronLeftIcon, ChevronRightIcon, LockIcon, Undo2Icon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/lib/utils.js";
import type { BlockPreviewApi } from "../blocks/types.js";
import type { CompiledContext, ToolDefinition } from "../types.js";
import type { SkillNode, TreeTool } from "./context-tree.js";
import type { SkillBlueprint } from "./skill-blueprint.js";
import { SkillContent, templatedNodes, ToolLine } from "./skill-content.js";
import { CARD, CardIcon, FOCUS_RING, lockSentence, skillIcon, SkillRow, SkillStatus } from "./skill-parts.js";

type PageBlock = CompiledContext["blocks"][number];

/** A tool that opens a locked skill, and the skill that has it. */
export type UnlockTool = { tool: TreeTool; from: SkillNode | null };

/**
 * A skill's page, inside the Context panel in place of the overview: the way back, its name
 * and where it stands, its own text, then what it can do and the skills inside it. The page
 * is the conversation's own for the skill the agent is on; otherwise the preview's copy,
 * which browsing and test runs use.
 */
export function SkillPageView({
  trail,
  page,
  blueprint,
  newToolNames,
  untryable,
  unlockTools,
  blockApi,
  canUndo,
  onUndo,
  onTry,
  onTryTreeTool,
  onOpenSkill,
  onBack,
}: {
  /** The skills this one sits in, outermost first, then the skill itself. */
  trail: readonly SkillNode[];
  /** The compile to show; null until the preview's copy of this skill arrives. */
  page: CompiledContext | null;
  blueprint: SkillBlueprint | null;
  newToolNames: ReadonlySet<string>;
  untryable: ReadonlySet<string>;
  unlockTools: readonly UnlockTool[];
  blockApi: Pick<BlockPreviewApi, "toolErrors" | "onToolSubmit">;
  canUndo: boolean;
  onUndo: () => void;
  onTry: (tool: ToolDefinition) => void;
  onTryTreeTool: (tool: TreeTool) => void;
  onOpenSkill: (path: string) => void;
  /** To the overview. */
  onBack: () => void;
}) {
  const skill = trail[trail.length - 1];
  const parent = trail.at(-2);
  // The overview says nothing about a skill further in than the agent has got. Its own page
  // does: what it waits for, and that the skill around it is not open either.
  const locked = skill.locks.length > 0;
  const outside = parent && !skill.reachable && !isOpened(parent) ? parent : null;
  const unopened = skill.children.length > 0 && !isOpened(skill);
  return (
    <article className="px-6 pt-1 pb-10" aria-label={skill.label}>
      <SkillPath key={`path:${skill.path}`} trail={trail} onOpenSkill={onOpenSkill} onBack={onBack} />
      <header>
        <div className="flex items-center gap-3">
          <CardIcon icon={skillIcon(skill)} muted={locked} />
          <h3 className="m-0 min-w-0 flex-1 text-lg leading-snug font-semibold">{skill.label}</h3>
          <SkillStatus skill={locked ? { ...skill, state: "locked" } : skill} />
        </div>
        {skill.description ? <p className="m-0 mt-2.5 text-pretty text-muted-foreground">{skill.description}</p> : null}
        {outside ? (
          <p className="m-0 mt-2.5 text-[0.8125rem] text-muted-foreground">
            Sits inside {outside.label}, which is not open yet.
          </p>
        ) : null}
      </header>
      {canUndo ? (
        <div className="mt-3 flex items-center gap-2.5 text-[0.8125rem] text-muted-foreground">
          <Button variant="outline" size="xs" onClick={onUndo}>
            <Undo2Icon aria-hidden="true" />
            Undo
          </Button>
          You tried a tool. Only your test copy changed, not the conversation.
        </div>
      ) : null}
      {page ? (
        <PageSections
          key={`page:${skill.path}`}
          skill={skill}
          locked={locked}
          page={page}
          blueprint={blueprint}
          newToolNames={newToolNames}
          untryable={untryable}
          blockApi={blockApi}
          onTry={onTry}
          onTryTreeTool={onTryTreeTool}
          onOpenSkill={onOpenSkill}
          unlock={locked ? <Unlock skill={skill} tools={unlockTools} onTry={onTryTreeTool} /> : null}
        />
      ) : (
        <div className="mt-4 flex flex-col gap-2" role="status" aria-label="Loading the skill">
          {[72, 88, 64].map((width) => (
            <span key={width} className="h-3.5 animate-pulse rounded bg-muted" style={{ width: `${width}%` }} />
          ))}
        </div>
      )}
      {skill.children.length > 0 ? (
        <section>
          <Heading>Skills inside</Heading>
          {unopened && skill.children.some((child) => !child.reachable && child.locks.length === 0) ? (
            <Note>The agent picks from these once it has opened {skill.label}.</Note>
          ) : null}
          {skill.children
            .filter((child) => child.state === null && child.locks.length > 0)
            .map((child) => (
              <Note key={child.path}>
                {child.label} {lockSentence(child).replace(/^U/, "u")}
              </Note>
            ))}
          <ul className={cn(CARD, "m-0 list-none p-1.5")}>
            {skill.children.map((child) => (
              <li key={child.path}>
                <SkillRow skill={child} onOpen={onOpenSkill} onTry={onTryTreeTool} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </article>
  );
}

/** More skills than this between "All context" and the page fold into "…". */
const PATH_SHOWN = 3;

/** The way back: a button one level up, and the path, every part of it clickable. */
function SkillPath({
  trail,
  onOpenSkill,
  onBack,
}: {
  trail: readonly SkillNode[];
  onOpenSkill: (path: string) => void;
  onBack: () => void;
}) {
  const [whole, setWhole] = useState(false);
  const above = trail.slice(0, -1);
  const parent = above.at(-1);
  const folds = !whole && above.length > PATH_SHOWN;
  const part = cn("max-w-52 truncate rounded-md px-1.5 py-0.5 text-foreground hover:bg-accent", FOCUS_RING);
  const link = (skill: SkillNode) => (
    <li key={skill.path} className="flex min-w-0 items-center gap-0.5">
      <ChevronRightIcon className="size-3 shrink-0" aria-hidden="true" />
      <button type="button" className={part} onClick={() => onOpenSkill(skill.path)}>
        {skill.label}
      </button>
    </li>
  );
  return (
    <nav className="mb-4 flex items-center gap-1.5 text-[0.8125rem] text-muted-foreground" aria-label="Path">
      <Button
        variant="outline"
        size="icon-sm"
        className="rounded-full"
        aria-label={`Back to ${parent ? parent.label : "All context"}`}
        onClick={() => (parent ? onOpenSkill(parent.path) : onBack())}
      >
        <ChevronLeftIcon aria-hidden="true" />
      </Button>
      <ol className="m-0 flex min-w-0 list-none flex-wrap items-center gap-0.5 p-0">
        <li>
          <button type="button" className={part} onClick={onBack}>
            All context
          </button>
        </li>
        {folds ? (
          <>
            {link(above[0])}
            <li className="flex items-center gap-0.5">
              <ChevronRightIcon className="size-3" aria-hidden="true" />
              <button type="button" className={part} aria-label="Show the whole path" onClick={() => setWhole(true)}>
                …
              </button>
            </li>
            {link(above[above.length - 1])}
          </>
        ) : (
          above.map(link)
        )}
      </ol>
    </nav>
  );
}

function Heading({ children }: { children: string }) {
  return <h4 className="m-0 mt-6 mb-2 text-[0.8125rem] font-semibold">{children}</h4>;
}

function Note({ children }: { children: ReactNode }) {
  return <p className="m-0 -mt-1 mb-2.5 text-[0.8125rem] text-muted-foreground">{children}</p>;
}

function Unlock({
  skill,
  tools,
  onTry,
}: {
  skill: SkillNode;
  tools: readonly UnlockTool[];
  onTry: (tool: TreeTool) => void;
}) {
  if (tools.length === 0) {
    return (
      <p className="m-0 mt-5 flex items-center gap-2 text-[0.8125rem]">
        <LockIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        {lockSentence(skill)}
      </p>
    );
  }
  return (
    <section>
      <Heading>What the agent can do to unlock it</Heading>
      <Note>{whereTools(tools)}</Note>
      <div className="flex flex-col gap-2">
        {tools.map(({ tool, from }) => (
          <ToolLine
            key={`${from?.path}:${tool.name}`}
            tool={tool}
            isNew={tool.isNew}
            locked={tool.lock?.sentence}
            onTry={() => onTry(tool)}
          />
        ))}
      </div>
    </section>
  );
}

/** "This tool is in Member portal.", for the tools that unlock a skill. */
function whereTools(tools: readonly UnlockTool[]): string {
  const places = [...new Set(tools.map(({ from }) => from?.label ?? "the agent's own tools"))];
  return `${tools.length === 1 ? "This tool is" : "These tools are"} in ${places.join(" and ")}.`;
}

/** The agent has read it. */
function isOpened(skill: SkillNode): boolean {
  return skill.state === "in-use" || skill.state === "read";
}

/** Text past either of these starts folded. */
const TEXT_SHOWN = { characters: 600, blocks: 5 };

function isText(block: PageBlock): boolean {
  return block.type === "instruction" || block.type === "text" || block.type === "doc" || block.type === "error";
}

function isLong(text: readonly PageBlock[]): boolean {
  const characters = text.reduce((sum, block) => sum + ("text" in block && block.type !== "doc" ? block.text.length : 0), 0);
  return characters > TEXT_SHOWN.characters || text.length > TEXT_SHOWN.blocks;
}

/** What every tool of a locked skill waits for. */
const WITH_SKILL = "Unlocks with this skill.";

function PageSections({
  skill,
  locked,
  page,
  blueprint,
  newToolNames,
  untryable,
  blockApi,
  onTry,
  onTryTreeTool,
  onOpenSkill,
  unlock,
}: {
  skill: SkillNode;
  locked: boolean;
  page: CompiledContext;
  blueprint: SkillBlueprint | null;
  newToolNames: ReadonlySet<string>;
  untryable: ReadonlySet<string>;
  blockApi: Pick<BlockPreviewApi, "toolErrors" | "onToolSubmit">;
  onTry: (tool: ToolDefinition) => void;
  onTryTreeTool: (tool: TreeTool) => void;
  onOpenSkill: (path: string) => void;
  unlock: ReactNode;
}) {
  const [all, setAll] = useState(false);
  // A live page carries the tools of every loaded skill; this shows the skill's own.
  const ownTools = page.tools.filter((tool) => tool.scope === "page" && (tool.skillPath ?? page.path) === page.path);
  const claimed = new Set(
    page.blocks.flatMap((block) => (block.type === "block" && block.claimedTools ? block.claimedTools : [])),
  );
  const tools = ownTools.filter((tool) => !claimed.has(tool.name));
  const compiledNames = new Set(page.tools.map((tool) => tool.name));
  // In the source, but not on this compile: not there yet, or used and gone.
  const others = skill.tools.filter((tool) => !compiledNames.has(tool.name) && !claimed.has(tool.name));

  const text = page.blocks.filter(isText);
  const patterns = page.blocks.filter((block) => block.type === "block");
  const inside = new Set(skill.children.map((child) => child.path));
  const elsewhere = page.blocks.filter((block) => block.type === "link" && !inside.has(block.to));
  const long = isLong(text);
  const shared = {
    templateNodes: blueprint ? templatedNodes(blueprint.nodes) : [],
    blockApi: {
      ...blockApi,
      canTry: (name: string) => page.tools.some((tool) => tool.name === name) && !untryable.has(name),
      onTry: (name: string) => {
        const tool = page.tools.find((candidate) => candidate.name === name);
        if (tool) onTry(tool);
      },
    },
    onOpenSkill,
  };
  return (
    <>
      {text.length > 0 ? (
        <section className="mt-3.5">
          <div className={cn(long && !all && "skill-text-folded")}>
            <SkillContent blocks={text} {...shared} />
          </div>
          {long ? (
            <button
              type="button"
              aria-expanded={all}
              className={cn("mt-2 rounded-md text-[0.8125rem] font-medium hover:underline", FOCUS_RING)}
              onClick={() => setAll(!all)}
            >
              {all ? "Show less" : "Show all"}
            </button>
          ) : null}
        </section>
      ) : null}
      {unlock}
      {patterns.length > 0 ? (
        <section className="mt-5">
          <SkillContent blocks={patterns} {...shared} />
        </section>
      ) : null}
      {tools.length > 0 || others.length > 0 ? (
        <section>
          <Heading>{locked ? "Tools it will get" : "Tools"}</Heading>
          <div className="flex flex-col gap-2">
            {tools.map((tool) => (
              <ToolLine
                key={tool.id}
                tool={tool}
                locked={locked ? WITH_SKILL : undefined}
                isNew={newToolNames.has(tool.name)}
                blocked={untryable.has(tool.name)}
                onTry={() => onTry(tool)}
              />
            ))}
            {others.map((tool) => (
              <ToolLine
                key={tool.name}
                tool={tool}
                locked={locked ? WITH_SKILL : tool.lock?.sentence}
                onTry={() => onTryTreeTool(tool)}
              />
            ))}
          </div>
        </section>
      ) : null}
      {elsewhere.length > 0 ? (
        <section>
          <Heading>Other skills it leads to</Heading>
          <SkillContent blocks={elsewhere} {...shared} />
        </section>
      ) : null}
    </>
  );
}
