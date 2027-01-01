import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  PlugIcon,
  WrenchIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { openSignIn } from "./open-sign-in.js";
import { cn } from "@/lib/utils.js";
import type { BlockPreviewApi } from "../blocks/types.js";
import type { McpServerSummary } from "../mcp/manager.js";
import type { PatternBlock } from "../types.js";
import { serverIconSources } from "./server-icon.js";
import { NewBadge } from "./agent-view.js";
import { shownChildren, type McpGroup, type SkillNode, type TreeTool } from "./context-tree.js";
import { SkillContent } from "./skill-content.js";
import {
  CARD,
  CardIcon,
  FOCUS_RING,
  InsideButton,
  isOpened,
  NestedSkills,
  skillIcon,
  SkillStatus,
  ToolButtons,
} from "./skill-parts.js";

/**
 * The Context tab: what is always available (the agent's instructions, its tools, its MCP
 * servers), then the top-level skills, each with its own tools, because those work only
 * while it is in use, and the skills inside it that the agent opened or just got. The rest
 * are on the skill's page.
 */
export function ContextTreeView({
  instructions,
  tools,
  blocks,
  blockApi,
  mcp,
  skills,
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
  /** What the agent renders outside its skills: a procedure, a situation. */
  blocks: readonly PatternBlock[];
  blockApi: BlockPreviewApi;
  mcp: readonly McpGroup[];
  skills: readonly SkillNode[];
  builtIn: readonly string[];
  onOpenInstructions: () => void;
  onOpenSkill: (path: string) => void;
  onTry: (tool: TreeTool) => void;
  onMcpConnect: (id: string) => void;
  onMcpDisconnect: (id: string) => void;
  onMcpRemove: (id: string) => void;
}) {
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

        {blocks.length > 0 ? (
          <div className="mt-5">
            <SkillContent blocks={blocks} templateNodes={[]} blockApi={blockApi} onOpenSkill={onOpenSkill} />
          </div>
        ) : null}

        {/* The blocks above may already show every tool; "None" would then be wrong. */}
        {tools.length === 0 && blocks.some((block) => block.claimedTools?.length) ? null : (
          <>
            <GroupLabel id="context-tools">Tools</GroupLabel>
            {tools.length === 0 ? <EmptyLine>None</EmptyLine> : <ToolButtons tools={tools} onTry={onTry} />}
          </>
        )}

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
        <div className="flex flex-col gap-2">
          {skills.map((skill) => (
            <SkillCard key={skill.path} skill={skill} onOpen={onOpenSkill} onTry={onTry} />
          ))}
        </div>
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

const CARD_BUTTON = cn(
  "group/card flex w-full min-w-0 items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-accent",
  FOCUS_RING,
);

/** The part of a card under its button: what belongs to the thing the card opens. */
const CARD_PART = "border-t border-border/70 px-3 py-2.5";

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

/**
 * A top-level skill as one card. Its top opens the skill's page: the button is named by the
 * skill and described by its description and status, so a screen reader hears the name first.
 * Under it are its tools and, on a dotted line, the skills inside it that matter now.
 */
function SkillCard({
  skill,
  onOpen,
  onTry,
}: {
  skill: SkillNode;
  onOpen: (path: string) => void;
  onTry: (tool: TreeTool) => void;
}) {
  const id = useId();
  const nests = shownChildren(skill).length > 0;
  const locked = skill.state === "locked";
  const describedBy = [skill.description ? `${id}-description` : null, skill.state ? `${id}-status` : null]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={cn(CARD, skill.state === "unlocked" && "border-skill ring-3 ring-skill/10")}>
      <div className="flex items-center transition-colors hover:bg-accent">
        <button
          type="button"
          aria-labelledby={`${id}-label`}
          aria-describedby={describedBy || undefined}
          className={cn("group/card flex min-w-0 flex-1 items-center gap-3 p-3 text-left", FOCUS_RING)}
          onClick={() => onOpen(skill.path)}
        >
          <CardIcon icon={skillIcon(skill)} muted={locked} />
          <CardText
            label={skill.label}
            isNew={false}
            detail={skill.description}
            labelId={`${id}-label`}
            detailId={`${id}-description`}
          />
          <SkillStatus id={`${id}-status`} skill={skill} />
          {skill.children.length === 0 ? <OpenArrow /> : null}
        </button>
        <InsideButton skill={skill} onOpen={onOpen} />
      </div>
      {skill.tools.length > 0 && !locked ? (
        <div className="skill-tools" data-nests={nests ? "" : undefined} role="group" aria-label={`Tools of ${skill.label}`}>
          <ToolButtons tools={skill.tools} opened={isOpened(skill)} onTry={onTry} />
        </div>
      ) : null}
      <NestedSkills skill={skill} onOpen={onOpen} onTry={onTry} className="mr-2 mb-2 ml-7" />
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
