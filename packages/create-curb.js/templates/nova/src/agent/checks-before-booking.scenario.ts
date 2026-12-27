import { scenario } from "curb/testing";
import { arenaFakes } from "./fakes.js";

/** Scripted caller lines, so this is a gate: asking what is free offers the times from the context and books nothing. */
export default scenario({
  name: "says what is free without booking",
  turns: ["Hi, what times are free tomorrow for eight people?"],
  fakes: arenaFakes,
  expectations: ["The agent names start times that are free tomorrow."],
  expect: ({ called, notCalled }) => [called("offer_times"), notCalled("check_free_times"), notCalled("book_arena")],
});
