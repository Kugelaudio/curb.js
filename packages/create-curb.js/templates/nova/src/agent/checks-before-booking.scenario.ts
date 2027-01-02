import { scenario } from "curb/testing";
import { arenaFakes } from "./fakes.js";

/** Scripted caller lines, so this is a gate: asking what is free offers the times from the context and books nothing. */
export default scenario({
  name: "says what is free without booking",
  turns: ["Hi, what times are free tomorrow for eight people?"],
  fakes: arenaFakes,
  expectations: ["The agent names start times that are free tomorrow."],
  expect: ({ called, notCalled, transcript }) => [
    called("offer_times"),
    notCalled("check_free_times"),
    // Not even held for a yes, which notCalled does not count.
    { name: "never tries book_arena", pass: !transcript.some((turn) => turn.toolCalls.some((call) => call.name === "book_arena")) },
  ],
});
