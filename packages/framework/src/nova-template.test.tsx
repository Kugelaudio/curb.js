import type { ComponentType } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "./agent-session.js";
import { AgentSiteRuntime } from "./index.js";
import type { AgentRunResponse } from "./llm/types.js";
import { scripted } from "./test-fixtures/booking.js";
import { toolResultProblem } from "./testing/scenario.js";

/**
 * The Nova starter's booking tool reads the booking back and books only on the caller's yes; the
 * model words the result. A cake ordered afterwards is confirmed by the tool's own line.
 */

const NOVA = "../../create-curb.js/templates/nova/src/agent/agent.tsx";
let App: ComponentType;

beforeAll(async () => {
  // By a path in a constant: a literal import would put the template under this package's `rootDir`.
  ({ App } = await vi.importActual<{ App: ComponentType }>(NOVA));
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2031-03-04T09:00:00Z") });
});

const DATE = "2031-03-05";
const FAKES = "../../create-curb.js/templates/nova/src/agent/fakes.ts";

describe("Nova's scenario fakes", () => {
  it("each give a result `curb test` takes, with the line the caller hears", async () => {
    const { arenaFakes } = await vi.importActual<{ arenaFakes: Record<string, (input: Record<string, unknown>) => unknown> }>(FAKES);
    const input = { date: DATE, time: "19:00", times: ["19:00"], players: 8, name: "Ben", birthday: true, cake: "vanilla", booking: "N-1" };
    for (const [tool, fake] of Object.entries(arenaFakes)) {
      expect({ tool, problem: toolResultProblem(fake(input)) }).toEqual({ tool, problem: undefined });
    }
  });
});
const call = (name: string, input: Record<string, unknown>) => ({ id: name, name, input });
const offer = call("offer_times", { date: DATE, players: 8, times: ["19:00"] });
const book = (extras: { birthday?: boolean; cake?: string; time?: string; name?: string; players?: number } = {}) =>
  call("book_arena", { date: DATE, time: "19:00", players: 8, name: "Ben", birthday: false, ...extras });
const cake = (flavour: string) => call("order_cake", { booking: "N-1", cake: flavour });
const step = (...toolCalls: AgentRunResponse["toolCalls"]): AgentRunResponse => ({ text: "", toolCalls });
const CAKE = "Tomorrow at 7 pm, 8 players, under Ben: you're booked, and your cake is ordered. Flavour:";

/** Nova after it offered 7 pm, with the model's steps for the caller's yes. */
async function afterTheOffer(...steps: AgentRunResponse[]) {
  const { llm, requests } = scripted([step(offer), ...steps]);
  const session = new AgentSession(new AgentSiteRuntime(<App />), llm);
  await session.runTurn("Eight of us tomorrow at seven.");
  const before = requests.length;
  return { session, asked: () => requests.length - before, last: () => JSON.stringify(requests.at(-1)) };
}

const results = (session: AgentSession) =>
  session.messages.flatMap((message) => (message.role === "tool" ? [message.result.ok] : []));

describe("Nova's confirmations", () => {
  const QUESTION = "Tomorrow at 7 pm, 8 players, under Ben";
  const ASK = `${QUESTION}. Shall I book it?`;
  const said = (text: string): AgentRunResponse => ({ text, toolCalls: [] });

  it("reads the booking back and books it only on the caller's yes", async () => {
    const { session, asked } = await afterTheOffer(step(book()), said("You're booked."));

    expect(await session.runTurn("Under Ben.")).toBe(ASK);
    expect(results(session)).toEqual([true, false]);
    expect(await session.runTurn("Yes.")).toBe("You're booked.");
    expect(results(session)).toEqual([true, false, true]);
    expect(asked()).toBe(2);
  });

  it.each([
    ["the menu's flavour, however the model writes it", "Vanilla cake", `${QUESTION}, with a vanilla cake. Shall I book it?`],
    ["no cake the arena does not sell", "lemon", ASK],
    ["no cake the caller turned down", "none", ASK],
  ])("reads back %s", async (_what, value, question) => {
    const { session } = await afterTheOffer(step(book({ birthday: true, cake: value })));

    expect(await session.runTurn("Under Ben.")).toBe(question);
  });

  it.each(["no", "no cake", "no thanks", "null", "unknown", "n/a", ""])("orders no cake for %j", async (value) => {
    const { session } = await afterTheOffer(step(book({ cake: value })), said("Booked."), step(cake(value)), said("Which flavour?"));
    await session.runTurn("Under Ben.");
    await session.runTurn("Yes.");
    await session.runTurn("And the cake.");

    // The offer, the held call, the booking with no cake, the refused order.
    expect(results(session)).toEqual([true, false, true, false]);
  });

  it("says a cake order with its booking, after one model request", async () => {
    const { session, asked } = await afterTheOffer(step(book({ birthday: true })), said("Booked. Which flavour?"), step(cake("chocolate")));
    await session.runTurn("Under Ben.");
    await session.runTurn("Yes.");

    expect(await session.runTurn("Chocolate.")).toBe(`${CAKE} chocolate.`);
    expect(asked()).toBe(3);
  });

  it.each([
    ["a booking with no number of players", [book({ players: 0 })]],
    ["a cake with no flavour", [cake("wanted")]],
  ])("leaves %s to the model", async (_what, calls) => {
    const { session, asked } = await afterTheOffer(step(...calls), said("Which was it?"));

    expect(await session.runTurn("Yes.")).toBe("Which was it?");
    expect(asked()).toBe(2);
  });

  it("stores the cake named before the yes with the booking", async () => {
    const { session, last } = await afterTheOffer(step(book({ cake: "Vanilla cake" })), said("Booked."));
    await session.runTurn("Under Ben, with a vanilla cake.");
    await session.runTurn("Yes.");

    // The bookings in Nova's context, so the store itself, not the words of the result.
    expect(last()).toContain("big arena, vanilla cake");
  });

  it("tells the model to ask for a flavour on a birthday without one", async () => {
    const { session, last } = await afterTheOffer(step(book({ birthday: true })), said("Which flavour?"));
    await session.runTurn("Under Ben.");
    await session.runTurn("Yes.");

    expect(last()).toContain("which flavour they would like");
  });

  it("asks one question at a time for two bookings of one step", async () => {
    const { session } = await afterTheOffer(step(book(), book({ time: "20:00", name: "Ada" })), said("Booked."));

    expect(await session.runTurn("Both, under Ben and Ada.")).toBe(ASK);
    await session.runTurn("Yes.");
    expect(results(session).filter(Boolean)).toHaveLength(2);
  });

  it("reads a corrected booking back again", async () => {
    const { session, last } = await afterTheOffer(step(book({ players: 6 })), step(book()), said("Booked."));
    await session.runTurn("Under Ben.");

    expect(await session.runTurn("No, make it eight.")).toBe(ASK);
    await session.runTurn("Yes.");
    expect(last()).toContain("N-1 Ben, 8 players");
  });

  it.each([
    ["a taken slot", book({ name: "Ada" })],
    ["a day that has passed", { ...book(), input: { ...book().input, date: "2031-03-03" } }],
  ])("asks nothing about %s", async (_what, refused) => {
    const { session } = await afterTheOffer(step(book()), said("Booked."), step(refused), said("That one is gone."));
    await session.runTurn("Under Ben.");
    await session.runTurn("Yes.");

    expect(await session.runTurn("Another eight, same time.")).toBe("That one is gone.");
    expect(results(session).at(-1)).toBe(false);
  });
});
