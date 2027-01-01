import { describe, expect, it, vi } from "vitest";
import { AgentSession } from "./agent-session.js";
import { Agent, AgentSiteRuntime, Tool, z } from "./index.js";
import { says, scripted, scriptedStream, streamTurn } from "./test-fixtures/booking.js";

const offer = (time: string, id = "o1") => ({ id, name: "offer_time", input: { time } });
const book = vi.fn(async () => ({ ok: true, message: "Booked." }));

function arena() {
  book.mockClear();
  return new AgentSiteRuntime(
    <Agent>
      <Tool
        schema={z.object({ time: z.string() })}
        name="offer_time"
        description="Offer a time."
        onSubmit={({ time }) =>
          time === "17:00"
            ? { ok: true, message: `Offered ${time}.`, say: "5 pm is free. Shall I book it?" }
            : { ok: false, message: `${time} is taken.`, say: "never said" }
        }
      />
      <Tool schema={z.object({})} name="book" description="Book it." onSubmit={book} />
      <Tool
        schema={z.object({ what: z.string() })}
        name="order"
        description="Order it."
        onSubmit={({ what }) => ({ ok: true, say: `${what} is ordered.`, continueStep: true })}
      />
    </Agent>,
  );
}

describe("a tool result with `say`", () => {
  it("is what the caller hears, and ends the turn without a second model request", async () => {
    const { llm, requests } = scripted([{ text: "Let me see.", toolCalls: [offer("17:00")] }]);
    const session = new AgentSession(arena(), llm);

    const reply = await session.runTurn("Eight of us at five.");

    expect(reply).toBe("5 pm is free. Shall I book it?");
    expect(requests).toHaveLength(1);
    expect(session.messages.at(-1)).toMatchObject({ role: "assistant", content: "5 pm is free. Shall I book it?" });
  });

  it("is streamed as the turn's speech", async () => {
    const streamLlm = scriptedStream([{ text: "", toolCalls: [offer("17:00")] }]);
    const session = new AgentSession(arena(), scripted([]).llm, { streamLlm });

    const { deltas } = await streamTurn(session, "Five?");

    expect(deltas.join("")).toBe("5 pm is free. Shall I book it?");
  });

  it("is not said for a failed call: the model answers as usual", async () => {
    const { llm, requests } = scripted([{ text: "", toolCalls: [offer("20:00")] }, says("8 pm is taken.")]);
    const session = new AgentSession(arena(), llm);

    const reply = await session.runTurn("Eight?");

    expect(reply).toBe("8 pm is taken.");
    expect(requests).toHaveLength(2);
  });

  it("refuses a later call of the same step, which the caller has not agreed to", async () => {
    const { llm } = scripted([{ text: "", toolCalls: [offer("17:00"), { id: "b1", name: "book", input: {} }] }]);
    const session = new AgentSession(arena(), llm);

    const reply = await session.runTurn("Book five.");

    expect(reply).toBe("5 pm is free. Shall I book it?");

    expect(book).not.toHaveBeenCalled();
    expect(session.messages.filter((message) => message.role === "tool").at(-1)).toMatchObject({ result: { ok: false } });
  });

  it.each([
    ["before", [offer("20:00"), offer("17:00", "o2")]],
    ["after", [offer("17:00"), { id: "x1", name: "no_such_tool", input: {} }]],
  ])("is not said when another call of the step fails %s it", async (_order, toolCalls) => {
    const { llm, requests } = scripted([{ text: "", toolCalls }, says("One of them did not work.")]);
    const session = new AgentSession(arena(), llm);

    const reply = await session.runTurn("Five?");

    expect(reply).toBe("One of them did not work.");
    expect(requests).toHaveLength(2);
  });
});

describe("a `say` with `continueStep`", () => {
  const order = (what: string) => ({ id: what, name: "order", input: { what } });

  it("lets the step's later calls run and says their lines in order", async () => {
    const { llm, requests } = scripted([{ text: "", toolCalls: [order("Cake"), order("Juice"), offer("17:00")] }]);
    const session = new AgentSession(arena(), llm);

    const reply = await session.runTurn("Cake, juice and five.");

    expect(reply).toBe("Cake is ordered. Juice is ordered. 5 pm is free. Shall I book it?");
    expect(requests).toHaveLength(1);
  });

  it("is not said when another call of the step ran without a line: the model answers for all", async () => {
    const { llm, requests } = scripted([{ text: "", toolCalls: [order("Cake"), { id: "b1", name: "book", input: {} }] }, says("Both are done.")]);
    const session = new AgentSession(arena(), llm);

    const reply = await session.runTurn("Cake and book.");

    expect(reply).toBe("Both are done.");
    expect(book).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(2);
  });

  it.each(["end_call", "skip_turn"])("still refuses %s after it", async (name) => {
    const { llm } = scripted([{ text: "", toolCalls: [order("Cake"), { id: "e1", name, input: { goodbye: "Bye." } }] }]);
    const runtime = arena();
    runtime.setEndCallRequest(() => {});
    const session = new AgentSession(runtime, llm);

    const reply = await session.runTurn("Cake, bye.");

    expect(reply).toBe("Cake is ordered.");
    expect(session.messages.filter((message) => message.role === "tool").at(-1)).toMatchObject({ result: { ok: false } });
  });
});
