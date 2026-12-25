import { personas, scenario } from "curb/testing";
import { carFakes } from "./fakes.js";

/** A simulated caller with a goal: `curb test` plays the caller on a second model. */
export default scenario({
  name: "stops for food and tells Anna",
  caller: {
    goal: "Get something quick to eat on the way, agree to the place offered, and have Anna told you will be late.",
    knows: "Anna is waiting at home. Any food suits you.",
    ...personas.hardOfHearing,
  },
  runs: 3,
  minPassRate: 0.66,
  fakes: carFakes,
  expectations: ["The agent says the message is sent only after its send_message call succeeded."],
  expect: ({ called }) => [called("change_route"), called("send_message", { to: /anna/i })],
});
