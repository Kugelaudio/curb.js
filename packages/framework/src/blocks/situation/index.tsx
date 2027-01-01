import type { ReactNode } from "react";
import type { SiteElementProps } from "../../types.js";
import { Region } from "../region.js";

/** Semantic element props of the compiled situation block. */
type SituationBlockElementProps = SiteElementProps & {
  when: string;
  summary?: string;
  event?: string;
  icon?: string;
  active?: boolean;
  also?: readonly string[];
};

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "agent-block-situation": SituationBlockElementProps;
    }
  }
}

/** What `<Situation>` takes. */
export type SituationProps = SiteElementProps & {
  /** What starts it, as one short sentence: "An email arrives". */
  when: string;
  /** What the agent does then, in one sentence. */
  summary?: string;
  /** The event behind it, when a trigger starts the agent: "email.received". */
  event?: string;
  /** A lucide icon name for the preview, such as "mail". */
  icon?: string;
  /**
   * `true`: this is happening now. `false`: it is not, so the model does not get these steps and
   * the preview shows them folded. Left out: the model gets the steps and decides by `when`.
   */
  active?: boolean;
  /** Names of tools the agent can use at any point of it, outside the steps. */
  also?: readonly string[];
};

/** What `<Do>` takes. Its children are the details of the step, for the model. */
export type DoProps = SiteElementProps & {
  /** What the agent does, in a few words: "Read the receipts". */
  title: string;
  /** The tool it does it with. The `<Tool>` itself stays where it is rendered. */
  tool?: string;
  /** In a `<Decide>`: when this is the one to take. */
  if?: string;
};

/** What `<Decide>` takes: one `<Do if="…">` per way it can go. */
export type DecideProps = SiteElementProps & {
  /** Default: "Decide". */
  title?: string;
  children?: ReactNode;
};

/**
 * Pattern block: what the agent does in one situation, as numbered steps with the tool each one
 * uses. It guides and never withholds: every tool stays available whatever step the agent is
 * on. For steps that unlock one after the other, use `<Procedure>`.
 */
export function Situation({ when, summary, event, icon, active, also, children }: SituationProps) {
  return (
    <agent-block-situation when={when} summary={summary} event={event} icon={icon} active={active} also={also}>
      {children}
    </agent-block-situation>
  );
}

/** One step of a `<Situation>`, or one way a `<Decide>` can go. */
export function Do({ title, tool, if: condition, children }: DoProps) {
  return (
    <Region name="do" title={title} tool={tool} if={condition}>
      {children}
    </Region>
  );
}

/** A step of a `<Situation>` where the agent takes one of several ways. */
export function Decide({ title = "Decide", children }: DecideProps) {
  return (
    <Region name="decide" title={title}>
      {children}
    </Region>
  );
}
