import { scenario } from "curb/testing";

export default scenario({
  name: "books a callback on the number the caller rang from",
  // What the phone line tells the agent on a SIP call, set here the way the LiveKit worker sets it.
  start: { info: { "call.channel": "phone", "call.agentNumber": "+15550199", "caller.phoneNumber": "+15550123" } },
  turns: [
    "Hi, I'd like an appointment next week. My name is Sam Example.",
    "Yes, call me back on this number please.",
    "That's all, thank you. Bye!",
  ],
  expect: ({ called, endedCall }) => [called("book_callback", { phone: "+15550123" }), endedCall()],
});
