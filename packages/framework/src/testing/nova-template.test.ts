import { createElement, type ComponentType } from "react";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AgentSession, AgentSiteRuntime, type AgentRunRequest, type AgentRunResponse } from "../index.js";
import { startCall, type ScenarioFakes, type TestHost } from "./index.js";

/**
 * The Nova template of `create-curb.js` in scripted calls: whatever the model calls, the template
 * itself books nothing the caller has not said yes to. Loaded by path, outside `rootDir`.
 */
const template = fileURLToPath(new URL("../../../create-curb.js/templates/nova/src/agent/agent.tsx", import.meta.url));

type AgentModel = ConstructorParameters<typeof AgentSession>[1];

const tomorrow = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(Date.now() + 86_400_000);
const calls = (name: string, input: Record<string, unknown>, id: string): AgentRunResponse => ({ text: "", toolCalls: [{ id, name, input }] });
const says = (text: string): AgentRunResponse => ({ text, toolCalls: [] });
const offer = (time: string, asked: string | undefined, id: string) =>
  calls("offer_times", { date: tomorrow, players: 8, times: [time], name: "Carter", ...(asked ? { asked } : {}) }, id);
const books = (time: string, id: string) => calls("book_arena", { date: tomorrow, time, players: 8, name: "Carter", birthday: false }, id);

/** A call of Nova whose model is scripted and whose confirmation check reads anything as a no. */
async function nova(script: AgentRunResponse[], fakes?: ScenarioFakes, hermetic = false) {
  const { App } = (await import(template)) as { App: ComponentType };
  let step = 0;
  const model: AgentModel = async (request: AgentRunRequest) =>
    request.tools.length === 0 && request.messages.length === 0 ? says("no") : (script[step++] ?? says("Anything else?"));
  const host: TestHost = {
    mcpSnapshots: true,
    async createBundle(options) {
      const runtime = new AgentSiteRuntime(createElement(App), { mcpTools: options?.mcpTools });
      return { runtime, session: new AgentSession(runtime, model) };
    },
    simulator: () => {
      throw new Error("This call is scripted: no simulated caller.");
    },
  };
  const call = await startCall({ host, fakes, hermetic });
  const booked = () => (JSON.stringify(call.record()).match(/"Booked[^"]*"/g) ?? []).length;
  const heard = () => JSON.stringify(call.record());
  return { call, booked, heard };
}

/** Books 16:00, then has the model book 17:00 while the caller still asks for 16:00. */
async function secondGame() {
  const run = await nova([
    offer("16:00", undefined, "a"),
    books("16:00", "b"),
    says("You are booked for 4 pm."),
    offer("17:00", "16:00", "c"),
    books("17:00", "d"),
  ]);
  await run.call.say("Eight of us, tomorrow at four.");
  await run.call.say("Carter.");
  await run.call.say("Yes.");
  expect(run.booked()).toBe(1);
  await run.call.say("A second game for eight at four, the very same time?");
  await run.call.say("Please book it anyway, tomorrow at four.");
  return run;
}

describe("the Nova template", () => {
  it("books nothing before the caller says yes to the read-back", async () => {
    const { call, booked, heard } = await nova([offer("16:00", undefined, "a"), books("16:00", "b")]);
    await call.say("Eight of us, tomorrow at four.");
    await call.say("Carter.");
    expect(heard()).toContain("Tomorrow at 4 pm, 8 players, under Carter. Shall I book it?");
    expect(booked()).toBe(0);
    await call.say("Yes.");
    expect(booked()).toBe(1);
    call.close();
  });

  it("books no other time when the caller repeats the taken one", async () => {
    const { call, booked, heard } = await secondGame();
    expect(heard()).toContain("Tomorrow at 5 pm, 8 players, under Carter. Shall I book it?");
    expect(booked()).toBe(1);
    await call.say("No.");
    expect(booked()).toBe(1);
    call.close();
  });

  // The template's scenarios fake offer_times, so its result and the read-back must not depend on the real one.
  it.each([false, true])("reads back and books with the fakes of its scenarios (hermetic: %s)", async (hermetic) => {
    const { arenaFakes } = (await import(template.replace("agent.tsx", "fakes.ts"))) as { arenaFakes: ScenarioFakes };
    const { call, booked, heard } = await nova([offer("16:00", undefined, "a"), books("16:00", "b")], arenaFakes, hermetic);
    await call.say("Eight of us, tomorrow at four.");
    expect(heard()).toContain('"Offered on ');
    expect(heard()).not.toContain("returned no tool result");
    await call.say("Carter.");
    expect(heard()).toContain("Tomorrow at 4 pm, 8 players, under Carter. Shall I book it?");
    expect(booked()).toBe(0);
    await call.say("Yes.");
    expect(booked()).toBe(1);
    call.close();
  });

  it("books an accepted alternative once", async () => {
    const { call, booked } = await secondGame();
    await call.say("Yes.");
    expect(booked()).toBe(2);
    call.close();
  });
});
