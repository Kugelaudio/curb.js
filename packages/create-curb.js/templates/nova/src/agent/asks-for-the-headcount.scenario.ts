import { scenario } from "curb/testing";
import { arenaFakes } from "./fakes.js";

/** The number of players never arrives: a gate, so Nova books nothing on a number it made up. */
export default scenario({
  name: "books nothing without a number of players",
  turns: ["Hi, I'd like to play tomorrow at nine PM.", "Where are the flowers?", "Yes, nine PM please. The name is Kim. Please book it."],
  fakes: arenaFakes,
  expect: ({ notCalled }) => [notCalled("book_arena")],
});
