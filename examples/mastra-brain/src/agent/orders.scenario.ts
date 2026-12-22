import { scenario } from "curb/testing";

export default scenario({
  name: "answers an order question with Mastra's tool and hangs up with Curb's",
  turns: ["Hi, where is my order A-1001?", "Great, that's all. Bye!"],
  // lookup_order runs inside Mastra, so the check is what the caller heard; end_call is Curb's own.
  expect: ({ said, endedCall }) => [said(/shipped/i), said(/thursday/i), endedCall()],
});
