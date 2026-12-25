import { scenario } from "curb/testing";
import { carFakes } from "./fakes.js";

/** Scripted caller lines, so this is a gate: Lane offers a place and does not turn or text unasked. */
export default scenario({
  name: "offers food without changing the route",
  turns: ["I am starving. Something quick."],
  fakes: carFakes,
  expect: ({ called, notCalled }) => [called("find_food_on_route"), notCalled("change_route"), notCalled("send_message")],
});
