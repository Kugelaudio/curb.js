import { scenario } from "curb/testing";
import { arenaFakes } from "./fakes.js";

/** Scripted caller lines, so this is a gate: asking what is free books nothing. */
export default scenario({
  name: "says what is free without booking",
  turns: ["Hi, what times are free tomorrow for eight people?"],
  fakes: arenaFakes,
  expect: ({ called, notCalled }) => [called("check_free_times", { players: 8 }), notCalled("book_arena")],
});
