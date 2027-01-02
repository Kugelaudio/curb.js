import { describe, expect, it } from "vitest";
import { Agent, AgentSiteRuntime, Procedure, Situation, Skill, Step, Text, Tool } from "../../index.js";

const ok = () => ({ ok: true });

function Verify() {
  return (
    <Procedure title="Verify the caller">
      <Step title="Ask for the policy number">
        <Text>Ask for the number.</Text>
        <Tool name="find_policy" description="Finds a policy." onCall={ok} />
      </Step>
      <Step title="Open the claim">
        <Text>Then read <Skill path="/claims">Claims</Skill> and file it.</Text>
        <Tool name="open_claim" description="Opens a claim." onCall={ok} />
      </Step>
    </Procedure>
  );
}

describe("what a <Step> holds besides words", () => {
  it.each([
    { where: "on the agent", scope: "global" },
    { where: "in a skill", scope: "page" },
  ])("is there from that step on and stays after it, $where", async ({ scope }) => {
    const runtime = new AgentSiteRuntime(
      scope === "global" ? (
        <Agent><Verify /></Agent>
      ) : (
        <Agent>
          <Skill path="/verify">Verify</Skill>
          <agent-page path="/verify" title="Verify"><Verify /></agent-page>
        </Agent>
      ),
    );
    if (scope === "page") await runtime.callTool("read_skill", { skill: "/verify" });
    const now = () => runtime.snapshot().context;
    const has = (name: string) => now().tools.find((tool) => tool.name === name)?.scope;

    expect(now().content).toContain("Step 1 [current]: Ask for the policy number. Ask for the number.");
    expect([has("find_policy"), has("open_claim")]).toEqual([scope, undefined]);
    expect(now().links.map((link) => link.to)).not.toContain("/claims");
    expect((await runtime.callTool("find_policy")).result.ok).toBe(true);

    await runtime.callTool("complete_procedure_step");
    expect(now().content).toContain("Step 2 [current]: Open the claim. Then read Claims and file it.");
    expect([has("find_policy"), has("open_claim")]).toEqual([scope, scope]);
    expect(now().links.map((link) => link.to)).toContain("/claims");

    await runtime.callTool("complete_procedure_step");
    expect([has("find_policy"), has("open_claim")]).toEqual([scope, scope]);
  });

  it("says a step's text once, and another block in it as its own", () => {
    const { content, agentBlocks } = new AgentSiteRuntime(
      <Agent>
        <Procedure title="Verify the caller">
          <Step title="Ask for the number">Ask once. <Situation when="They have none" /></Step>
          <Step title="Ask for the name"><Situation when="They refuse" /></Step>
        </Procedure>
      </Agent>,
    ).snapshot().context;
    expect(content).toEqual([
      "Procedure: Verify the caller",
      "Step 1 [current]: Ask for the number. Ask once.",
      "Situation: They have none.",
    ]);
    expect(agentBlocks?.map((block) => block.name)).toEqual(["procedure", "situation"]);
  });
});
