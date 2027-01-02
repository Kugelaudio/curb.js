import type { ComponentType } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "./agent-session.js";
import { AgentSiteRuntime } from "./index.js";
import type { AgentRunResponse } from "./llm/types.js";
import { scripted } from "./test-fixtures/booking.js";
import { toolResultProblem } from "./testing/scenario.js";

/**
 * The Nova starter books only on the caller's yes to the booking it read back, and says what it
 * booked in words of its own, with no model request after the yes.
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
const text = (words: string): AgentRunResponse => ({ text: words, toolCalls: [] });
const GAME = "Tomorrow at 7 pm, 8 players, under Ben";
const ASKED = `${GAME}. Shall I book it?`;
const BOOKED = `${GAME}: you're booked`;
const CAKE = `${BOOKED}, and your cake is ordered. Flavour:`;

/** Nova after it offered 7 pm, with the model's steps from the caller's name on. */
async function afterTheOffer(...steps: AgentRunResponse[]) {
  const { llm, requests } = scripted([step(offer), ...steps]);
  const session = new AgentSession(new AgentSiteRuntime(<App />), llm);
  await session.runTurn("Eight of us tomorrow at seven.");
  const before = requests.length;
  return { session, asked: () => requests.length - before, last: () => JSON.stringify(requests.at(-1)) };
}

const results = (session: AgentSession) =>
  session.messages.flatMap((message) => (message.role === "tool" ? [message.result.ok] : []));
/** How many games `book_arena` made. */
const booked = (session: AgentSession) =>
  session.messages.filter((message) => message.role === "tool" && message.toolName === "book_arena" && message.result.ok).length;

describe("Nova's bookings", () => {
  it("reads the booking back, books on the yes and says so, after one model request", async () => {
    const { session, asked } = await afterTheOffer(step(book()));

    expect(await session.runTurn("Ben.")).toBe(ASKED);
    expect(booked(session)).toBe(0);
    expect(await session.runTurn("Yes.")).toBe(`${BOOKED}.`);
    expect(booked(session)).toBe(1);
    expect(asked()).toBe(1);
  });

  // The call that booked without a yes: a pause split the caller's sentence, the reply to its
  // first half was cut before they heard it, and the rest of it looked like the answer.
  it("books nothing on words that followed a question the caller never heard", async () => {
    const { session } = await afterTheOffer(step(book()), step(book()));
    const say = async (words: string) => {
      let reply = "";
      for await (const event of session.runTurnStream(words, { spoken: true, readBackHeardOnPlayout: true })) {
        if (event.type === "delta") reply += event.delta;
      }
      return reply;
    };

    expect(await say("Ben.")).toBe(ASKED);
    // Not played: the caller was still talking.
    expect(await say("yes please.")).toBe(ASKED);
    expect(booked(session)).toBe(0);
    session.replyPlayed();
    expect(await say("Yes.")).toBe(`${BOOKED}.`);
    expect(booked(session)).toBe(1);
  });

  it.each([
    ["it is someone's birthday", book({ birthday: true })],
    ["the caller wants a cake but named no flavour", book({ cake: "wanted" })],
    ["the caller named a cake the arena does not sell", book({ cake: "lemon" })],
  ])("leaves the question about the cake to the model when %s", async (_why, booking) => {
    const { session, asked } = await afterTheOffer(step(booking), text("Booked. Which flavour?"));

    expect(await session.runTurn("Ben.")).toBe(ASKED);
    expect(await session.runTurn("Yes.")).toBe("Booked. Which flavour?");
    expect(asked()).toBe(2);
  });

  it.each(["none", "no", "no cake", "no thanks", "null", "unknown", "n/a", ""])("orders no cake for %j", async (value) => {
    const { session } = await afterTheOffer(step(book({ cake: value })), step(cake(value)), text("Which flavour?"));

    await session.runTurn("Ben.");
    expect(await session.runTurn("Yes.")).toBe(`${BOOKED}.`);
    await session.runTurn("And the cake.");
    // The offer, the held booking, the booking with no cake, the refused order.
    expect(results(session)).toEqual([true, false, true, false]);
  });

  it("asks about the menu's flavour however the model writes it, and orders it", async () => {
    const { session, asked } = await afterTheOffer(step(book({ birthday: true, cake: "Vanilla cake" })));

    expect(await session.runTurn("Ben, with a vanilla cake.")).toBe(`${GAME}, with a vanilla cake. Shall I book it?`);
    expect(await session.runTurn("Yes, please.")).toBe(`${CAKE} vanilla.`);
    expect(asked()).toBe(1);
  });

  it("says a later cake order with its booking, after one model request", async () => {
    const { session, asked } = await afterTheOffer(step(book({ birthday: true })), text("Which flavour?"), step(cake("chocolate")));
    await session.runTurn("Ben.");
    await session.runTurn("Yes.");

    expect(await session.runTurn("Chocolate.")).toBe(`${CAKE} chocolate.`);
    expect(asked()).toBe(3);
  });

  it.each([
    ["a second booking", book({ time: "20:00", name: "Ada" })],
    ["a question about another day", call("check_free_times", { date: "2031-03-20", players: 8 })],
  ])("asks about one booking at a time, and leaves a step with %s to the model", async (_what, other) => {
    const { session, asked } = await afterTheOffer(step(book(), other), text("Booked. One more thing."));

    expect(await session.runTurn("Ben.")).toBe(ASKED);
    expect(await session.runTurn("Yes.")).toBe("Booked. One more thing.");
    expect(booked(session)).toBe(1);
    expect(asked()).toBe(2);
  });

  it.each([
    ["a booking with no number of players", book({ players: 0 })],
    ["a booking at a time nothing starts", book({ time: "03:00" })],
    ["a cake with no flavour", cake("wanted")],
  ])("asks nothing for %s and leaves it to the model", async (_what, refused) => {
    const { session, asked } = await afterTheOffer(step(refused), text("Which was it?"));

    expect(await session.runTurn("Ben.")).toBe("Which was it?");
    expect(booked(session)).toBe(0);
    expect(session.pendingConfirmation).toBeNull();
    expect(asked()).toBe(2);
  });

  it("stores the cake named before the yes with the booking", async () => {
    const { session, last } = await afterTheOffer(step(book({ cake: "Vanilla cake" })), text("Anytime."));
    await session.runTurn("Under Ben, with a vanilla cake.");
    await session.runTurn("Yes.");
    await session.runTurn("Thanks.");

    // The bookings in Nova's context, so the store itself, not the words of the result.
    expect(last()).toContain("big arena, vanilla cake");
  });

  it("tells the model to ask for a flavour on a birthday without one", async () => {
    const { session, last } = await afterTheOffer(step(book({ birthday: true })), text("Which flavour?"));
    await session.runTurn("Under Ben.");
    await session.runTurn("Yes.");

    expect(last()).toContain("which flavour they would like");
  });

  it("asks one question at a time for two bookings of one step", async () => {
    const { session } = await afterTheOffer(step(book(), book({ time: "20:00", name: "Ada" })), text("Booked."));

    expect(await session.runTurn("Both, under Ben and Ada.")).toBe(ASKED);
    await session.runTurn("Yes.");
    expect(results(session).filter(Boolean)).toHaveLength(2);
  });

  it("reads a corrected booking back again", async () => {
    const { session, last } = await afterTheOffer(step(book({ players: 6 })), step(book()), text("Anytime."));
    await session.runTurn("Under Ben.");

    expect(await session.runTurn("No, make it eight.")).toBe(ASKED);
    await session.runTurn("Yes.");
    await session.runTurn("Thanks.");
    expect(last()).toContain("N-1 Ben, 8 players");
  });

  it.each([
    ["a taken slot", book({ name: "Ada" })],
    ["a day that has passed", { ...book(), input: { ...book().input, date: "2031-03-03" } }],
  ])("asks nothing about %s", async (_what, refused) => {
    const { session } = await afterTheOffer(step(book()), step(refused), text("That one is gone."));
    await session.runTurn("Under Ben.");
    await session.runTurn("Yes.");

    expect(await session.runTurn("Another eight, same time.")).toBe("That one is gone.");
    expect(results(session).at(-1)).toBe(false);
  });
});
