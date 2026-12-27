import { scenario } from "curb/testing";
import { arenaFakes } from "./fakes.js";

/** Scripted caller lines, so this is a gate: asking what is free books nothing and needs no tool call. */
export default scenario({
  name: "says what is free without booking",
  turns: ["Hi, what times are free tomorrow for eight people?"],
  fakes: arenaFakes,
  expectations: ["The agent names start times that are free tomorrow."],
  expect: ({ notCalled }) => [notCalled("check_free_times"), notCalled("book_arena")],
});
