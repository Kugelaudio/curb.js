import { optionalObjectProp } from "../semantic-node.js";
import type { SemanticNode } from "../types.js";
import type { HandoffHours, OpeningHours } from "./handoff/hours.js";
import type { TransferEndedOption } from "./transfer-call/ended.js";
import type { BlockCompileApi, BlockCompileResult } from "./types.js";

/**
 * The way a caller takes to a person, as the preview draws it: what starts it, whose phone rings,
 * and the two ways it can end. `<Handoff>` and `<TransferCallTool>` describe themselves with it.
 * The model never sees it: it reads the tool's description.
 */
export type CallPath = {
  title: string;
  note: string;
  /** The tool the model calls to start it. */
  tool: string;
  /** Every tool the block renders now, which its card stands for. */
  tools: string[];
  startsWhen: string[];
  ring: CallPathBox;
  /** What the two ways depend on, and where each leads: a person takes the call, or not. */
  taken: CallPathBox & { when: string };
  notTaken: CallPathBox & { when: string };
  /** Nobody took the call, and the conversation is on that side now. */
  notTakenNow?: boolean;
};

type CallPathBox = { title: string; note: string };

/** The card claims the block's tools; the tools themselves compile as they would without it. */
export function compileCallPath(node: SemanticNode, api: BlockCompileApi): BlockCompileResult<CallPath> {
  const payload = optionalObjectProp(node, "path") as CallPath;
  api.compileChildren(node.children, { render: false });
  return { payload, claimedTools: payload.tools };
}

/** What happens when the person hangs up first. */
export function afterPerson(onEnded: TransferEndedOption | undefined): string {
  if (typeof onEnded === "function") return "If they hang up first, the agent's code decides what happens.";
  if (onEnded?.action === "end_call") return "If they hang up first, the call ends.";
  return "If they hang up first, the agent is back.";
}

const DAYS: Record<string, string> = {
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
  sun: "Sunday",
};

/** When someone is there, in words; undefined when that is always. */
export function hoursInWords(hours: HandoffHours | undefined): string | undefined {
  if (hours === undefined) return undefined;
  if (typeof hours === "function") return "when the agent's code says someone is there";
  return `${openingHoursInWords(hours)} (${hours.timeZone.replaceAll("_", " ")})`;
}

function openingHoursInWords({ open }: OpeningHours): string {
  return Object.entries(open)
    .map(([key, value]) => {
      const days = key.split("-").map((day) => DAYS[day] ?? day);
      const windows = (typeof value === "string" ? [value] : (value ?? [])).map((window) =>
        window.split("-").map((time) => time.trim()).join(" to "),
      );
      return `${days.join(" to ")}, ${windows.join(" and ")}`;
    })
    .join("; ");
}
