import { ChevronRightIcon, FileTextIcon, LockIcon, LockOpenIcon, WrenchIcon, ZapIcon } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.js";
import { cn } from "@/lib/utils.js";
import { NewBadge } from "./agent-view.js";
import { shownChildren, type SkillNode, type TreeTool } from "./context-tree.js";
import { resolveIcon } from "./icon.js";

/** What the overview's skill cards and a skill's page have in common. */

export const CARD = "overflow-hidden rounded-2xl border border-border bg-card";

export const FOCUS_RING =
  "focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none focus-visible:ring-inset";

export function CardIcon({ icon: Icon, muted = false }: { icon: typeof WrenchIcon; muted?: boolean }) {
  return (
    <span
      className={cn(
        "grid size-8 shrink-0 place-items-center rounded-[10px]",
        muted ? "bg-accent text-muted-foreground" : "bg-skill/10 text-skill",
      )}
    >
      <Icon className="size-4" aria-hidden="true" />
    </span>
  );
}

export function skillIcon(skill: Pick<SkillNode, "icon" | "interactive">): typeof WrenchIcon {
  return resolveIcon(skill.icon) ?? (skill.interactive ? ZapIcon : FileTextIcon);
}

/** What a locked skill waits for, in one sentence. */
export function lockSentence(skill: Pick<SkillNode, "locks">): string {
  return skill.locks[0]?.sentence ?? "Unlocks later in the conversation.";
}

const STATUS = "flex shrink-0 items-center gap-1.5 text-[0.78rem] whitespace-nowrap text-muted-foreground";

/** Where a skill stands in the conversation. */
export function SkillStatus({ id, skill }: { id?: string; skill: SkillNode }) {
  switch (skill.state) {
    case null:
      return null;
    case "in-use":
      return (
        <span id={id} className={STATUS}>
          <span className="size-[7px] rounded-full bg-success" aria-hidden="true" />
          In use
        </span>
      );
    case "read":
      return (
        <span id={id} className={STATUS}>
          Read earlier
        </span>
      );
    case "unlocked":
      return (
        <span id={id} className={cn(STATUS, "rounded-full bg-skill/10 px-2.5 py-0.5 font-medium text-skill")}>
          <LockOpenIcon className="size-3.5" aria-hidden="true" />
          Just unlocked
        </span>
      );
    case "locked":
      return <LockedStatus id={id} hint={lockSentence(skill)} />;
  }
}

/** "Locked", with the reason on hover; a screen reader hears it with the label. */
export function LockedStatus({ id, hint }: { id?: string; hint: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span id={id} className={cn(STATUS, "cursor-help hover:text-foreground")} />}>
        <LockIcon className="size-3.5" aria-hidden="true" />
        Locked
        <span className="sr-only">. {hint}</span>
      </TooltipTrigger>
      <TooltipContent>{hint}</TooltipContent>
    </Tooltip>
  );
}

/** Names shown on hover before "and N more". */
const NAMES_SHOWN = 3;

/** "3 inside": names the first few on hover, and opens the skill's page at the list. */
export function InsideButton({ skill, onOpen }: { skill: SkillNode; onOpen: (path: string) => void }) {
  const count = skill.children.length;
  if (count === 0) return null;
  const more = count - NAMES_SHOWN;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={`${count} ${count === 1 ? "skill" : "skills"} inside ${skill.label}`}
            className={cn(
              "mr-1 flex shrink-0 items-center gap-1 rounded-full py-1 pr-1.5 pl-2.5 text-[0.78rem] whitespace-nowrap text-muted-foreground hover:bg-accent-foreground/10 hover:text-foreground",
              FOCUS_RING,
            )}
            onClick={() => onOpen(skill.path)}
          />
        }
      >
        {count} inside
        <ChevronRightIcon className="size-3.5" aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent className="block px-3 py-2">
        <span className="font-medium">{count === 1 ? "1 skill" : `${count} skills`} inside</span>
        <ul className="m-0 mt-1 list-disc pl-4">
          {skill.children.slice(0, NAMES_SHOWN).map((child) => (
            <li key={child.path}>
              {child.label}
              {child.state === "locked" ? " (locked)" : ""}
            </li>
          ))}
        </ul>
        {more > 0 ? <span className="mt-1 block opacity-75">and {more} more</span> : null}
      </TooltipContent>
    </Tooltip>
  );
}

type RowProps = { onOpen: (path: string) => void; onTry: (tool: TreeTool) => void };

/** The skills under a card or a row, hung on a dotted line. Each level shows only what
 * {@link shownChildren} picks, to any depth. */
export function NestedSkills({ skill, className, ...rest }: RowProps & { skill: SkillNode; className?: string }) {
  const shown = shownChildren(skill);
  if (shown.length === 0) return null;
  return (
    <ul className={cn("skill-branch", className)}>
      {shown.map((child) => (
        <li key={child.path}>
          <SkillRow skill={child} {...rest} />
        </li>
      ))}
    </ul>
  );
}

/** A skill as one line: its name opens its page. */
export function SkillRow({ skill, onOpen, onTry }: RowProps & { skill: SkillNode }) {
  const id = useId();
  const Icon = skillIcon(skill);
  const locked = skill.state === "locked";
  const showsTools = (skill.state === "in-use" || skill.state === "unlocked") && skill.tools.length > 0;
  return (
    <>
      <div className="flex items-center rounded-[10px] transition-colors hover:bg-accent">
        <button
          type="button"
          aria-labelledby={`${id}-label`}
          aria-describedby={skill.state ? `${id}-status` : undefined}
          className={cn("flex min-h-9 min-w-0 flex-1 items-center gap-2.5 rounded-[10px] px-1 py-1.5 pr-2 text-left", FOCUS_RING)}
          onClick={() => onOpen(skill.path)}
        >
          <Icon className={cn("size-4 shrink-0", locked ? "text-muted-foreground" : "text-skill")} aria-hidden="true" />
          <span id={`${id}-label`} className="min-w-0 flex-1 truncate text-sm font-medium">
            {skill.label}
          </span>
          <SkillStatus id={`${id}-status`} skill={skill} />
        </button>
        <InsideButton skill={skill} onOpen={onOpen} />
      </div>
      {showsTools ? (
        <div className="pt-0.5 pr-2 pb-2 pl-[30px]" role="group" aria-label={`Tools of ${skill.label}`}>
          <ToolButtons tools={skill.tools} onOpen={onOpen} onTry={onTry} />
        </div>
      ) : null}
      <NestedSkills skill={skill} onOpen={onOpen} onTry={onTry} className="ml-3" />
    </>
  );
}

/** What a locked tool says on hover. */
export function lockedToolHint(sentence: string): string {
  return `${sentence} The agent cannot use this tool until then.`;
}

/** Beyond this many, the rest of the tools wait behind "N more". */
const TOOLS_SHOWN = 6;

/** Tools as buttons: pressing one opens it to read and try, its description is in the tooltip.
 * A locked one says what it waits for instead, and opens its skill's page. */
export function ToolButtons({
  tools,
  onOpen,
  onTry,
  fallbackIcon = WrenchIcon,
}: {
  tools: readonly TreeTool[];
  /** Open a locked tool's skill; absent where the tools belong to none. */
  onOpen?: (path: string) => void;
  onTry: (tool: TreeTool) => void;
  fallbackIcon?: typeof WrenchIcon;
}) {
  const [all, setAll] = useState(false);
  // One hidden tool would take the room of the button that hides it. A new tool always shows.
  const collapses = !all && tools.length > TOOLS_SHOWN + 1;
  const shown = collapses ? tools.filter((tool, index) => index < TOOLS_SHOWN || tool.isNew) : tools;
  const hidden = tools.length - shown.length;
  return (
    <div className="flex flex-wrap gap-1.5">
      {shown.map((tool) => (
        <ToolButton
          key={tool.name}
          tool={tool}
          icon={resolveIcon(tool.icon) ?? fallbackIcon}
          onOpen={onOpen}
          onTry={onTry}
        />
      ))}
      {hidden > 0 ? (
        <Button variant="ghost" size="xs" onClick={() => setAll(true)}>
          {hidden} more
        </Button>
      ) : null}
    </div>
  );
}

function ToolButton({
  tool,
  icon,
  onOpen,
  onTry,
}: {
  tool: TreeTool;
  icon: typeof WrenchIcon;
  onOpen?: (path: string) => void;
  onTry: (tool: TreeTool) => void;
}) {
  const { lock, skillPath } = tool;
  const Icon = lock ? LockIcon : icon;
  const description = lock ? lockedToolHint(lock.sentence) : tool.description;
  const opensSkill = lock && onOpen && skillPath ? () => onOpen(skillPath) : null;
  const props = {
    variant: "outline",
    size: "xs",
    className: cn("max-w-full", lock && "border-dashed text-muted-foreground"),
    "aria-label": lock ? `${tool.name}, locked. ${lock.sentence}` : `Try ${tool.name}${tool.isNew ? ", new" : ""}`,
    "aria-haspopup": opensSkill ? undefined : "dialog",
    onClick: opensSkill ?? (() => onTry(tool)),
  } as const;
  const content = (
    <>
      <Icon className="text-muted-foreground" aria-hidden="true" />
      <span className="truncate">{tool.name}</span>
      {tool.isNew ? <NewBadge /> : null}
    </>
  );
  if (!description) return <Button {...props}>{content}</Button>;
  return (
    <Tooltip>
      <TooltipTrigger render={<Button {...props} />}>{content}</TooltipTrigger>
      <TooltipContent side="bottom" align="start">
        {description}
      </TooltipContent>
    </Tooltip>
  );
}
