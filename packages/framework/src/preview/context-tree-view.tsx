import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  LockIcon,
  PlugIcon,
  WrenchIcon,
  ZapIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip.js";
import { openSignIn } from "./open-sign-in.js";
import { cn } from "@/lib/utils.js";
import type { McpServerSummary } from "../mcp/manager.js";
import { serverIconSources } from "./server-icon.js";
import { NewBadge } from "./agent-view.js";
import type { McpGroup, SkillNode, TreeTool } from "./context-tree.js";
import { resolveIcon } from "./icon.js";

/**
 * The Context tab: what is always available (the agent's instructions, its tools, its MCP
 * servers), then the skills as the folders they live in. Everything that opens is a card
 * with one arrow. A skill's card also holds what belongs to it: its own tools, because
 * those work only while it is in use, and the skills inside it.
 */
export function ContextTreeView({
  instructions,
  tools,
  mcp,
  skills,
  initiallyOpen,
  liveSkillPath,
  builtIn,
  onOpenInstructions,
  onOpenSkill,
  onTry,
  onMcpConnect,
  onMcpDisconnect,
  onMcpRemove,
}: {
  instructions: { firstSentence: string; size: string; isNew: boolean; empty: boolean };
  tools: readonly TreeTool[];
  mcp: readonly McpGroup[];
  skills: readonly SkillNode[];
  /** Skills whose sub-skills start showing; recomputed as the conversation moves. */
  initiallyOpen: ReadonlySet<string>;
  liveSkillPath: string;
  builtIn: readonly string[];
  onOpenInstructions: () => void;
  onOpenSkill: (path: string) => void;
  onTry: (tool: TreeTool) => void;
  onMcpConnect: (id: string) => void;
  onMcpDisconnect: (id: string) => void;
  onMcpRemove: (id: string) => void;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(initiallyOpen));
  // When the agent moves to another skill, open what it needs to show there too; what the
  // viewer opened or closed stays as it is.
  useEffect(() => {
    setOpen((current) => new Set([...current, ...initiallyOpen]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveSkillPath]);
  const toggle = (path: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  return (
    <div className="flex flex-col">
      <section className="px-6 pt-[22px] pb-6">
        <h3 className="m-0 text-[15px] font-semibold">Always available</h3>
        <div className={cn(CARD, "mt-3.5")}>
          <button type="button" aria-haspopup="dialog" className={CARD_BUTTON} onClick={onOpenInstructions}>
            <CardIcon icon={FileTextIcon} />
            <CardText
              label="Instructions"
              isNew={instructions.isNew}
              detail={instructions.empty ? "None yet: add a <SystemPrompt> to your agent." : instructions.firstSentence}
            />
            {instructions.empty ? null : (
              <span className="shrink-0 text-[0.78rem] text-muted-foreground">{instructions.size}</span>
            )}
            <OpenArrow />
          </button>
        </div>

        <GroupLabel id="context-tools">Tools</GroupLabel>
        {tools.length === 0 ? <EmptyLine>None</EmptyLine> : null}
        {tools.length > 0 ? <ToolButtons tools={tools} onTry={onTry} /> : null}

        {mcp.length > 0 ? (
          <>
            <GroupLabel>MCP servers</GroupLabel>
            <div className="flex flex-col gap-2">
              {mcp.map((group) => (
                <McpServerRow
                  key={group.server.id}
                  group={group}
                  onTry={onTry}
                  onConnect={onMcpConnect}
                  onDisconnect={onMcpDisconnect}
                  onRemove={onMcpRemove}
                />
              ))}
            </div>
          </>
        ) : null}
      </section>

      <section className="border-t border-border/70 px-6 pt-[22px] pb-6">
        <h3 className="m-0 text-[15px] font-semibold">Skills</h3>
        <p className="m-0 mt-0.5 mb-3.5 text-[0.8125rem] text-muted-foreground">Your agent opens one when it needs it.</p>
        {skills.length === 0 ? <EmptyLine>None</EmptyLine> : null}
        <SkillCards skills={skills} open={open} onToggle={toggle} onOpen={onOpenSkill} onTry={onTry} />
      </section>

      {builtIn.length > 0 ? (
        <p className="m-0 border-t border-border/70 px-6 pt-3 pb-3.5 text-[0.78rem] text-muted-foreground">
          Built in: {builtIn.join(", ")}
        </p>
      ) : null}
    </div>
  );
}

function GroupLabel({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <h4 id={id} className="m-0 mt-6 mb-1.5 scroll-mt-4 text-[0.8125rem] font-semibold">
      {children}
    </h4>
  );
}

function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="m-0 py-1 text-[0.8125rem] text-muted-foreground">{children}</p>;
}

/** Something that opens. It has a border at rest, so it looks pressable before the pointer
 * is on it, and answers the pointer over the part that opens it. */
const CARD = "overflow-hidden rounded-xl border border-border bg-card";

const FOCUS_RING = "focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none focus-visible:ring-inset";

const CARD_BUTTON = cn(
  "group/card flex w-full min-w-0 items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-accent",
  FOCUS_RING,
);

/** The part of a card under its button: what belongs to the thing the card opens. */
const CARD_PART = "border-t border-border/70 px-3 py-2.5";

function CardIcon({ icon: Icon }: { icon: typeof WrenchIcon }) {
  return (
    <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-skill/10 text-skill">
      <Icon className="size-4" aria-hidden="true" />
    </span>
  );
}

/**
 * A server's own icon, or the plug while none loads. It tries what {@link serverIconSources}
 * lists, one after the other, and only ever asks the server's own site.
 */
function ServerIcon({ server }: { server: McpServerSummary }) {
  const sources = serverIconSources(server);
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const [loaded, setLoaded] = useState<string | null>(null);
  const source = sources.find((candidate) => !failed.has(candidate));
  if (!source) return <CardIcon icon={PlugIcon} />;
  return (
    <span className="relative size-8 shrink-0">
      {loaded === source ? null : <CardIcon icon={PlugIcon} />}
      <span
        className={cn(
          "absolute inset-0 grid place-items-center rounded-lg border border-border bg-white",
          loaded !== source && "invisible",
        )}
      >
        <img
          key={source}
          src={source}
          alt=""
          referrerPolicy="no-referrer"
          className="size-5 object-contain"
          onLoad={() => setLoaded(source)}
          onError={() => setFailed((current) => new Set(current).add(source))}
        />
      </span>
    </span>
  );
}

/** The one arrow a card has: it says that pressing the card opens it. */
function OpenArrow() {
  return (
    <ChevronRightIcon
      className="size-4 shrink-0 text-muted-foreground transition-transform group-hover/card:translate-x-0.5 group-hover/card:text-foreground motion-reduce:transition-none"
      aria-hidden="true"
    />
  );
}

/** A card's name with its New mark, and what it is for in at most two lines. The ids let
 * the card's button point at its parts. */
function CardText({
  label,
  isNew,
  detail,
  labelId,
  detailId,
}: {
  label: string;
  isNew: boolean;
  detail?: string;
  labelId?: string;
  detailId?: string;
}) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="flex min-w-0 items-center gap-2 text-sm font-medium">
        <span id={labelId} className="truncate">
          {label}
        </span>
        {isNew ? <NewBadge /> : null}
      </span>
      {detail ? (
        <span id={detailId} className="line-clamp-2 text-[0.8125rem] leading-snug text-muted-foreground">
          {detail}
        </span>
      ) : null}
    </span>
  );
}

/** Beyond this many, the rest of the tools wait behind "N more". */
const TOOLS_SHOWN = 6;

/** Tools as buttons: pressing one opens it to read and try. The description is in the
 * tooltip and the Try dialog. */
function ToolButtons({
  tools,
  onTry,
  fallbackIcon = WrenchIcon,
}: {
  tools: readonly TreeTool[];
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
        <ToolButton key={tool.name} tool={tool} icon={resolveIcon(tool.icon) ?? fallbackIcon} onTry={onTry} />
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
  icon: Icon,
  onTry,
}: {
  tool: TreeTool;
  icon: typeof WrenchIcon;
  onTry: (tool: TreeTool) => void;
}) {
  const props = {
    variant: "outline",
    size: "xs",
    className: "max-w-full",
    "aria-label": `Try ${tool.name}${tool.isNew ? ", new" : ""}`,
    "aria-haspopup": "dialog",
    onClick: () => onTry(tool),
  } as const;
  const content = (
    <>
      <Icon className="text-muted-foreground" aria-hidden="true" />
      <span className="truncate">{tool.name}</span>
      {tool.isNew ? <NewBadge /> : null}
    </>
  );
  if (!tool.description) return <Button {...props}>{content}</Button>;
  return (
    <Tooltip>
      <TooltipTrigger render={<Button {...props} />}>{content}</TooltipTrigger>
      <TooltipContent side="bottom" align="start">
        {tool.description}
      </TooltipContent>
    </Tooltip>
  );
}

/** Where a skill stands in the conversation, at the end of its card. */
function SkillStatus({ id, state }: { id: string; state: NonNullable<SkillNode["state"]> }) {
  return (
    <span id={id} className="flex shrink-0 items-center gap-1.5 text-[0.78rem] text-muted-foreground">
      {state === "in-use" ? (
        <>
          <span className="size-[7px] rounded-full bg-success" aria-hidden="true" />
          In use
        </>
      ) : state === "locked" ? (
        <>
          <LockIcon className="size-3.5" aria-hidden="true" />
          Locked
        </>
      ) : (
        "Read"
      )}
    </span>
  );
}

type SkillCardsProps = {
  skills: readonly SkillNode[];
  open: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onOpen: (path: string) => void;
  onTry: (tool: TreeTool) => void;
};

function SkillCards({ skills, ...rest }: SkillCardsProps) {
  return (
    <div className="flex flex-col gap-2">
      {skills.map((skill) => (
        <SkillCard key={skill.path} skill={skill} {...rest} />
      ))}
    </div>
  );
}

/**
 * A skill as one card. Its top opens the skill's page: the button is named by the skill and
 * described by its description and status, so a screen reader hears the name first. Under
 * it, in the same border, is what belongs to the skill: the words the agent is reading while
 * it is in use, its tools, and the skills inside it behind a button that says how many.
 */
function SkillCard({ skill, open, onToggle, onOpen, onTry }: Omit<SkillCardsProps, "skills"> & { skill: SkillNode }) {
  const id = useId();
  const expanded = open.has(skill.path);
  const Icon = resolveIcon(skill.icon) ?? (skill.interactive ? ZapIcon : FileTextIcon);
  const inside = skill.children.length;
  const describedBy = [skill.description ? `${id}-description` : null, skill.state ? `${id}-status` : null]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={CARD}>
      <button
        type="button"
        aria-labelledby={`${id}-label`}
        aria-describedby={describedBy || undefined}
        aria-haspopup="dialog"
        className={CARD_BUTTON}
        onClick={() => onOpen(skill.path)}
      >
        <CardIcon icon={Icon} />
        <CardText
          label={skill.label}
          isNew={skill.isNew}
          detail={skill.description}
          labelId={`${id}-label`}
          detailId={`${id}-description`}
        />
        {skill.state ? <SkillStatus id={`${id}-status`} state={skill.state} /> : null}
        <OpenArrow />
      </button>
      {skill.words ? (
        <p className={cn(CARD_PART, "m-0 text-[0.8125rem]")}>
          <span className="line-clamp-3 whitespace-pre-line">{skill.words}</span>
        </p>
      ) : null}
      {skill.tools.length > 0 ? (
        <div className={CARD_PART} role="group" aria-label={`Tools of ${skill.label}`}>
          <ToolButtons tools={skill.tools} onTry={onTry} />
        </div>
      ) : null}
      {inside > 0 ? (
        <>
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={`${inside} ${inside === 1 ? "skill" : "skills"} inside ${skill.label}`}
            className={cn(
              "flex w-full items-center justify-between border-t border-border/70 px-3 py-2 text-left text-[0.8125rem] font-medium transition-colors hover:bg-accent",
              FOCUS_RING,
            )}
            onClick={() => onToggle(skill.path)}
          >
            {inside} {inside === 1 ? "skill" : "skills"} inside
            <ChevronDownIcon
              className={cn(
                "size-4 text-muted-foreground transition-transform motion-reduce:transition-none",
                expanded && "rotate-180",
              )}
              aria-hidden="true"
            />
          </button>
          {expanded ? (
            <div className="border-t border-border/70 bg-background p-2">
              <SkillCards skills={skill.children} open={open} onToggle={onToggle} onOpen={onOpen} onTry={onTry} />
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function serverHost(server: McpServerSummary): string | null {
  if (!server.url) return null;
  try {
    return new URL(server.url).host;
  } catch {
    return server.url;
  }
}

/**
 * An MCP server: its name, how many tools it brings when connected, and it expands to
 * where it lives, what went wrong, the actions it needs and its tools. A server that needs
 * signing in says so on its row, because nothing works until someone does.
 */
function McpServerRow({
  group,
  onTry,
  onConnect,
  onDisconnect,
  onRemove,
}: {
  group: McpGroup;
  onTry: (tool: TreeTool) => void;
  onConnect: (id: string) => void;
  onDisconnect: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  const { server, tools } = group;
  const [expanded, setExpanded] = useState(false);
  // Signing in is one click: when the server answers "Sign in" with its login page, open it.
  const pendingSignIn = useRef(false);
  useEffect(() => {
    if (!pendingSignIn.current || server.status !== "auth_required" || !server.authUrl) return;
    pendingSignIn.current = false;
    openSignIn(server.authUrl);
  }, [server.status, server.authUrl]);
  const signIn = () => {
    if (server.authUrl) {
      openSignIn(server.authUrl);
      return;
    }
    pendingSignIn.current = true;
    onConnect(server.id);
  };
  const host = serverHost(server);
  const toolCount = server.toolCount ?? tools.length;

  return (
    <div className={CARD}>
      <div className="flex items-center transition-colors hover:bg-accent">
        <button
          type="button"
          aria-expanded={expanded}
          className={cn("flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5 text-left", FOCUS_RING)}
          onClick={() => setExpanded((value) => !value)}
        >
          <ServerIcon server={server} />
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{server.id}</span>
          {server.status === "auth_required" ? null : <ServerStatus server={server} toolCount={toolCount} />}
          <ChevronDownIcon
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
              expanded && "rotate-180",
            )}
            aria-hidden="true"
          />
        </button>
        {server.status === "auth_required" ? (
          <Button variant="outline" size="xs" className="mr-3" onClick={signIn}>
            Sign in
          </Button>
        ) : null}
      </div>
      {expanded ? (
        <div className={cn(CARD_PART, "flex flex-col gap-2 text-[0.8125rem]")}>
          {host ? <span className="text-muted-foreground">{host}</span> : null}
          {server.status === "auth_required" ? (
            <span className="text-muted-foreground">Sign in before its tools work.</span>
          ) : null}
          {server.status === "error" && server.message ? (
            <span className="break-words text-destructive">{server.message}</span>
          ) : null}
          {tools.length > 0 ? (
            <ToolButtons
              tools={tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                icon: tool.icon,
                definition: tool,
                isNew: false,
              }))}
              onTry={onTry}
              fallbackIcon={PlugIcon}
            />
          ) : null}
          <span className="flex flex-wrap gap-2 empty:hidden">
            {server.status === "ready" ? (
              <Button variant="ghost" size="xs" onClick={() => onDisconnect(server.id)}>
                Disconnect
              </Button>
            ) : server.status === "disconnected" || server.status === "error" ? (
              <Button variant="outline" size="xs" onClick={() => onConnect(server.id)}>
                {server.status === "error" ? "Retry" : "Connect"}
              </Button>
            ) : null}
            {server.removable ? (
              <Button variant="ghost" size="xs" className="text-destructive" onClick={() => onRemove(server.id)}>
                Remove
              </Button>
            ) : null}
          </span>
        </div>
      ) : null}
    </div>
  );
}

function ServerStatus({ server, toolCount }: { server: McpServerSummary; toolCount: number }) {
  const ready = server.status === "ready";
  const connecting = server.status === "connecting";
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-[0.78rem] text-muted-foreground">
      <span
        className={cn("size-[7px] rounded-full", ready ? "bg-success" : connecting ? "bg-border" : "bg-destructive")}
        aria-hidden="true"
      />
      {ready ? `${toolCount} ${toolCount === 1 ? "tool" : "tools"}` : connecting ? "Connecting…" : "Not connected"}
    </span>
  );
}
