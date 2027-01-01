import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Agent, AgentSiteRuntime, Handoff, TransferCallTool } from "../index.js";
import { getBlockPreview } from "./preview-registry.js";

/** The one card of an agent, as text. */
function card(runtime: AgentSiteRuntime): string {
  const blocks = runtime.snapshot().context.agentBlocks!;
  expect(blocks).toHaveLength(1);
  const Preview = getBlockPreview(blocks[0]!.name)!;
  const api = { toolErrors: {}, onToolSubmit: async () => {}, canTry: () => true, onTry: () => {} };
  return renderToStaticMarkup(<Preview payload={blocks[0]!.payload} api={api} />).replace(/<[^>]+>/g, "|");
}

const hours = { timeZone: "Europe/Berlin", open: { "mon-fri": "08:00-18:00", sat: ["09:00-12:00", "13:00-14:00"] } } as const;

describe("the card of a way to a person", () => {
  it("shows a handoff's starts, number, hours and both outcomes, and adds nothing to what the model reads", () => {
    const runtime = new AgentSiteRuntime(<Agent><Handoff to="+493012345678" hours={hours} afterFailedAttempts={2} /></Agent>);
    const { context } = runtime.snapshot();
    expect(context.content).toEqual([]);
    expect(context.tools.map((tool) => tool.name)).toContain("handoff");
    expect(context.agentBlocks).toMatchObject([{ name: "handoff", claimedTools: ["handoff"] }]);
    const text = card(runtime);
    for (const part of [
      "3 errors or missed replies in a row",
      "2 failed attempts in a row",
      "Rings +493012345678",
      "Up to 30 seconds, Monday to Friday, 08:00 to 18:00; Saturday, 09:00 to 12:00 and 13:00 to 14:00 (Europe/Berlin)",
      "Closed or no answer",
      "The agent offers a callback",
    ]) expect(text).toContain(part);
    expect(text).not.toContain("Happening now");
  });

  it("marks the callback side while a callback is offered", async () => {
    const runtime = new AgentSiteRuntime(<Agent><Handoff to="+493012345678" hours={() => false} /></Agent>);
    await runtime.callTool("handoff", { reason: "caller_requested", summary: "Wants help.", announce: "One moment." });
    expect(runtime.snapshot().context.agentBlocks).toMatchObject([{ claimedTools: ["handoff", "request_callback"] }]);
    expect(card(runtime)).toContain("Happening now");
  });

  it("shows that a warm transfer asks the person first", () => {
    const runtime = new AgentSiteRuntime(
      <Agent>
        <TransferCallTool to="+493012345679" description="A billing dispute" warm={{ consultTimeoutSeconds: 20 }} onEnded={{ action: "end_call" }} />
      </Agent>,
    );
    const text = card(runtime);
    for (const part of ["A billing dispute", "Asks +493012345679 first", "20 seconds to answer", "They say yes", "No, or no reply", "the call ends"]) {
      expect(text).toContain(part);
    }
  });
});
