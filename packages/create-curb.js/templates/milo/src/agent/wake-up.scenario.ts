import { personas, scenario } from "curb/testing";
import { homeFakes } from "./fakes.js";

/** A simulated caller with a goal: `curb test` plays the caller on a second model. */
export default scenario({
  name: "sets a gentle wake-up",
  caller: {
    goal: "Have the home wake you gently at seven in the morning, then say good night.",
    knows: "You sleep in the bedroom. Seven means seven in the morning.",
    ...personas.hardOfHearing,
  },
  runs: 3,
  minPassRate: 0.66,
  fakes: homeFakes,
  expectations: ["The agent says the wake-up is set only after its set_wake_up call succeeded."],
  expect: ({ called }) => [called("set_wake_up", { time: "07:00" })],
});
