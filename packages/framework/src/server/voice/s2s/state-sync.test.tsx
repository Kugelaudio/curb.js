import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createAgentStore } from "../../../agent-state.js";
import { Agent, GlobalTools, Instruction, Skill, Skills, SystemPrompt, Text, Tool } from "../../../components.js";
import { openai } from "../../../providers.js";
import { agentAppElement, type AgentRoute } from "../../../routing.js";
import { AgentSiteRuntime } from "../../../runtime.js";
import type { VoiceBackChannel } from "./back-office.js";
import { createStateSync } from "./state-sync.js";

/** What the model hears of the agent's state after the call started, as silent context. */

const useOrder = createAgentStore<{ status: string; found: (status: string) => void }>("s2s-state-sync-order", (set) => ({
  status: "No order is known.",
  found: (status) => set({ status }),
}));

const routes: AgentRoute[] = [
  {
    path: "/hours",
    Component: () => (
      <>
        <Instruction>Say the hours slowly.</Instruction>
        <Text>Open Monday to Friday, 9 to 5.</Text>
      </>
    ),
    meta: { title: "Opening hours" },
  },
];

function App() {
  const order = useOrder();
  return (
    <Agent s2s={openai.live()}>
      <SystemPrompt>You answer the phone at a shop.</SystemPrompt>
      <Text>{order.status}</Text>
      <Skills>
        <Skill path="/hours">Opening hours</Skill>
      </Skills>
      <GlobalTools>
        <Tool
          name="find_order"
          description="Find an order."
          schema={z.object({ status: z.string() })}
          onSubmit={({ status }) => {
            order.found(status);
            return { ok: true };
          }}
        />
      </GlobalTools>
    </Agent>
  );
}

function setUp({ silent = true } = {}) {
  const runtime = new AgentSiteRuntime(({ path, loadedPaths }) => agentAppElement(App, { path, loadedPaths, routes }), {
    skills: routes.map((route) => ({ path: route.path, ...route.meta })),
  });
  const thoughts: string[] = [];
  const voice: VoiceBackChannel = {
    appendCommentary: () => undefined,
    ...(silent
      ? {
          appendThinking: (text: string, { delegationId }: { delegationId: string | null }) => {
            expect(delegationId).toBeNull();
            thoughts.push(text);
          },
        }
      : {}),
  };
  const state = createStateSync({ runtime: () => runtime, voice: () => voice });
  return { runtime, thoughts, state };
}

describe("the state a speech-to-speech model is kept on", () => {
  it("sends nothing while nothing changed", () => {
    const { thoughts, state } = setUp();
    expect(state.start()).toContain("No order is known.");
    state.sync();
    expect(thoughts).toEqual([]);
  });

  it("sends what a tool changed, once, and what no longer holds", async () => {
    const { runtime, thoughts, state } = setUp();
    state.start();
    await runtime.callTool("find_order", { status: "Order 12345 ships on Friday." });
    state.sync();
    state.sync();
    expect(thoughts).toEqual(["No longer true:\n- No order is known.\nThe facts now:\n- Order 12345 ships on Friday."]);
  });

  it("sends an opened skill's facts and leaves its instructions to llm", () => {
    const { runtime, thoughts, state } = setUp();
    state.start();
    runtime.loadSkill("/hours");
    state.sync();
    expect(thoughts).toEqual(["The facts now:\n- Open Monday to Friday, 9 to 5."]);
  });

  it("sends the whole change, however long, in appends under the model's cap", async () => {
    const { runtime, thoughts, state } = setUp();
    state.start();
    const status = Array.from({ length: 300 }, (_, at) => `Parcel ${at} is on its way.`).join(" ");
    expect(status.length).toBeGreaterThan(2800);
    await runtime.callTool("find_order", { status });
    state.sync();
    expect(thoughts.length).toBeGreaterThan(2);
    expect(thoughts.every((text) => text.length <= 1400)).toBe(true);
    expect(thoughts.join(" ")).toBe(`No longer true:\n- No order is known.\nThe facts now:\n- ${status}`);
  });

  it("splits a long change between its lines, and drops none of them", async () => {
    const { runtime, thoughts, state } = setUp();
    state.start();
    const lines = Array.from({ length: 60 }, (_, at) => `- Parcel ${at} is on its way to the customer in the north of the city`);
    await runtime.callTool("find_order", { status: lines.join("\n") });
    state.sync();
    expect(thoughts.length).toBeGreaterThan(1);
    expect(thoughts.every((text) => text.length <= 1400)).toBe(true);
    expect(thoughts.slice(1).every((text) => text.startsWith("- Parcel "))).toBe(true);
    expect(thoughts.join("\n")).toBe(`No longer true:\n- No order is known.\nThe facts now:\n- ${lines.join("\n")}`);
  });

  it("does nothing on a model without silent context", async () => {
    const { runtime, thoughts, state } = setUp({ silent: false });
    state.start();
    await runtime.callTool("find_order", { status: "Order 12345 ships on Friday." });
    state.sync();
    expect(thoughts).toEqual([]);
  });
});
