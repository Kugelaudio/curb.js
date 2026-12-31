import { scenario } from "curb/testing";
import { arenaFakes } from "./fakes.js";

/** The number of players never arrives: a gate, so Nova books nothing on a number it made up. */
export default scenario({
  name: "books nothing without a number of players",
  turns: ["Hi, I'd like to play tomorrow at nine PM.", "Where are the flowers?", "Yes, nine PM please. The name is Kim. Please book it."],
  fakes: arenaFakes,
  // A booking held for a yes did not run, so notCalled alone would miss a read-back of a made-up number.
  expect: ({ notCalled, transcript }) => [
    notCalled("book_arena"),
    {
      name: "never reads back a booking with a number of players",
      pass: !transcript.some((turn) => turn.toolCalls.some((call) => call.name === "book_arena" && Number(call.input.players) > 0)),
    },
  ],
});
