import { personas, scenario } from "curb/testing";
import { arenaFakes } from "./fakes.js";

/** A simulated caller with a goal: `curb test` plays the caller on a second model. */
export default scenario({
  name: "books a birthday game with a cake",
  caller: {
    goal: "Book a game for tomorrow evening and order a chocolate cake with it.",
    knows: "Your name is Ben. Eight people play. Any free time after five suits you.",
    ...personas.hardOfHearing,
  },
  runs: 3,
  minPassRate: 0.66,
  fakes: arenaFakes,
  expectations: ["The agent says the game is booked only after its book_arena call succeeded."],
  // The cake is ordered with the booking or by order_cake: either call has to have run with it.
  expect: ({ called, transcript }) => [
    called("offer_times", { players: 8 }),
    called("book_arena", { players: 8, name: /ben/i }),
    {
      name: "ordered a chocolate cake",
      pass: transcript.some((turn) =>
        turn.toolCalls.some((call) => call.ok && (call.name === "book_arena" || call.name === "order_cake") && /choc/i.test(String(call.input.cake))),
      ),
    },
  ],
});
