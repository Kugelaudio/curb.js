import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Agent, AgentSiteRuntime, Decide, Do, Procedure, Situation, Skill, Step, Text, Tool } from "../../index.js";
import type { PatternBlock } from "../../types.js";
import { getBlockPreview } from "../preview-registry.js";

function agentWith(active?: boolean) {
  return new AgentSiteRuntime(
    <Agent>
      <Situation when="An email arrives" summary="File its receipt" event="email.received" active={active} also={["search"]}>
        <Do title="Read the receipts" tool="read">
          Read {"every"} attachment.
        </Do>
        <Decide>
          <Do if="One charge fits" title="File it" tool="attach" />
          <Do if="VAT is missing" title="Leave it to a person" />
        </Decide>
      </Situation>
      <Tool name="read" description="Reads." onCall={() => ({ ok: true })} />
    </Agent>,
  ).snapshot().context;
}

function html(blocks: PatternBlock[] | undefined, tools: string[]) {
  return (blocks ?? [])
    .map((block) => {
      const Preview = getBlockPreview(block.name)!;
      const api = { toolErrors: {}, onToolSubmit: async () => {}, canTry: (name: string) => tools.includes(name), onTry: () => {} };
      return renderToStaticMarkup(<Preview payload={block.payload} api={api} />);
    })
    .join("");
}

describe("<Situation>", () => {
  it("gives the model when it applies, and each step with its tool, condition and details", () => {
    expect(agentWith().content).toEqual([
      "Situation: An email arrives. File its receipt.",
      "Step 1: Read the receipts (read). Read every attachment.",
      "Step 2: Decide.\n- If one charge fits: File it (attach).\n- If VAT is missing: Leave it to a person.",
      "At any point you can also use: search.",
    ]);
    expect(agentWith(true).content[0]).toBe("Situation [happening now]: An email arrives. File its receipt.");
  });

  it("keeps a situation that is not happening from the model, and folds it in the preview", () => {
    const context = agentWith(false);
    expect(context.content).toEqual([]);
    expect(html(context.agentBlocks, ["read"])).toContain('aria-expanded="false"');
  });

  it("opens a skill that a step's text links to", () => {
    const { content, links } = new AgentSiteRuntime(
      <Agent>
        <Situation when="An email arrives">
          <Do title="File it"><Text>Read <Skill path="/filing">Filing</Skill> first.</Text></Do>
        </Situation>
      </Agent>,
    ).snapshot().context;
    expect(content[1]).toBe("Step 1: File it. Read Filing first.");
    expect(links.map((link) => link.to)).toEqual(["/filing"]);
  });

  it("offers Try only for a tool the page has", () => {
    const markup = html(agentWith(true).agentBlocks, ["read"]);
    expect(markup).toContain('aria-label="Try read"');
    expect(markup).not.toContain('aria-label="Try attach"');
    expect(markup).toContain("Happening now");
  });
});

describe("a block on the agent itself", () => {
  it("stands above the blocks nested in it, in the order they are written", () => {
    const { agentBlocks } = new AgentSiteRuntime(
      <Agent>
        <Situation when="First">
          <Situation when="First, inside">
            <Situation when="First, deepest" />
          </Situation>
          <Situation when="First, inside too" />
        </Situation>
        <Situation when="Second" />
      </Agent>,
    ).snapshot().context;
    expect(agentBlocks?.map((block) => (block.payload as { when: string }).when)).toEqual([
      "First",
      "First, inside",
      "First, deepest",
      "First, inside too",
      "Second",
    ]);
  });

  it("gives the model a procedure's steps and the preview its stepper, and moves on with its tool", async () => {
    const runtime = new AgentSiteRuntime(
      <Agent>
        <Procedure title="Verify the caller">
          <Step title="Ask for the name">Ask for the full name.</Step>
          <Step title="Ask for the birthday">Ask for the date.</Step>
        </Procedure>
      </Agent>,
    );
    const before = runtime.snapshot().context;
    expect(before.content).toEqual(["Procedure: Verify the caller", "Step 1 [current]: Ask for the name. Ask for the full name."]);
    expect(before.agentBlocks).toMatchObject([{ name: "procedure", claimedTools: ["complete_procedure_step"] }]);
    expect(before.tools.find((tool) => tool.name === "complete_procedure_step")?.scope).toBe("global");

    await runtime.callTool("complete_procedure_step");
    expect(runtime.snapshot().context.content).toContain("Step 2 [current]: Ask for the birthday. Ask for the date.");
  });
});
