# Human handoff

Hand the caller to a person when they ask for one or when the agent cannot help, and take a
callback request when nobody is there.

Project: `examples/human-handoff`.

```tsx
import { Agent, GlobalTools, Handoff, SystemPrompt } from "curb";

<Agent>
  <SystemPrompt>You book and move appointments for the service desk.</SystemPrompt>
  <GlobalTools>
    <Handoff
      to="+493012345678"
      hours={{ timeZone: "Europe/Berlin", open: { "mon-fri": "08:00-17:00", sat: "09:00-12:00" } }}
      onCallbackRequest={async (request) => {
        // { name, phone, reason, summary }: send it where someone reads it, your ticket system here.
        await fetch("https://tickets.example.com/callbacks", { method: "POST", body: JSON.stringify(request) });
      }}
    />
  </GlobalTools>
</Agent>
```

`<Handoff>` gives the model a `handoff` tool, and takes over itself when things go wrong:

| When | `reason` | Who decides |
|---|---|---|
| The caller asks for a person ("Ich möchte mit einem Menschen sprechen") | `caller_requested` | the model |
| The agent cannot help: the caller keeps repeating themselves, it cannot answer, or what they need is not something it can do | `agent_stuck` | the model |
| Something is not working: 3 tool calls in a row threw, or 3 turns in a row ended without a reply (`afterErrors`) | `agent_failure` | the framework, without asking the model |
| Nothing is broken, but 3 tool calls in a row answered no, when you set `afterFailedAttempts={3}` | `agent_stuck` | the framework, without asking the model |

The model passes a `summary` for the person taking over (who the caller is, what they want,
what was already collected) and one `announce` sentence in the caller's language. When the
framework hands off on its own, the caller hears a fixed line in the agent's language instead:
after errors "Entschuldigung, bei mir funktioniert gerade etwas nicht. Einen Moment, ich verbinde
Sie mit einem Kollegen.", and after failed attempts one that claims no fault, "Entschuldigung, ich
komme hier leider nicht weiter. Einen Moment, ich verbinde Sie mit einem Kollegen." When a handoff reaches nobody after turns without a reply, the model may
still be down, so the caller hears the callback offer as a fixed line too ("Ich konnte gerade
niemanden erreichen. Nennen Sie mir bitte Ihren Namen und die Nummer, unter der wir Sie
zurückrufen können.").

What happens next:

- **Within `hours`** the caller hears the announcement, then a ringback while `to` rings, and the
  person takes over, as with [`<TransferCallTool>`](#transfer-from-your-own-code). A mailbox that
  picks up counts as answered, so switch it off on the target number.
- **Outside `hours`**, when nobody answers, the line is busy, or the call cannot be put through
  (a browser call, the preview), nobody is dialed or the dial ends, and the model is told to offer a
  callback. A `request_callback` tool appears: the model asks for the caller's name and the
  number to call back on (on a phone call, the number they call from is the default, when it is
  known; a caller who withheld their number is asked for one) and
  records it. `onCallbackRequest` gets `{ name, phone, reason, summary }`.
- `hours` may be a function instead, sync or async, for holidays or a shared calendar:
  `hours={async (now) => !(await isHoliday(now)) && isWeekday(now)}`. One that throws counts as
  closed, so the caller is offered a callback, and the error is logged.

**The call's record.** On a hosted call each handoff is a `curb.handoff` event with `reason`,
`summary`, `outcome` (`answered`, `no_answer`, `busy`, `failed`, `refused`, or `closed` outside
the hours) and, for a refusal, `code`. Each callback request is a `curb.callback_request` event
with `name`, `phone`, `reason` and `summary`. A traced call ([Tracing](./tracing.md)) gets a
`handoff` event on its span with the reason and the outcome only.

**What counts.** A tool call of yours that fails is one of two things, and each has its own count:

| The tool | Counts toward | Example |
|---|---|---|
| threw [`ToolUnavailableError`](./functions/errors.md#toolunavailableerror), or any error but a `ToolInputError` | `afterErrors` | The order system does not answer; a bug in the handler; an MCP server that cannot be reached |
| answered `ok: false`, or threw `ToolInputError` | `afterFailedAttempts` | "That slot is taken", "No order 123" |

So a caller who asks for three slots that are taken is not handed off, and is never told that
something is not working: the model offers another slot. Throw `ToolUnavailableError` where a tool
finds its system down, so that an outage counts as one
([Calling your own API from a tool](./tools.md#calling-your-own-api-from-a-tool)).

A tool call that works starts both counts again. `read_skill`, `skip_turn`, `end_call` and the
handoff's own tools count for neither. A call the caller confirmed (`<Tool confirm>`) counts when
it runs. A turn without a reply is one where the model failed or timed out, answered nothing
twice, or used all its steps; a turn that ends in a reply starts the turn count again.
`afterErrors={false}` leaves it to the model.

**Hand off after failed attempts.** With `afterFailedAttempts` unset, the model decides when it
is stuck, and you can tell it when in the system prompt ("If three slots in a row are taken, hand
the caller to a colleague"). Set it when that must not depend on the model:

```tsx
<Handoff to="+493012345678" afterFailedAttempts={3} />
```

**Testing.** Under `curb say` and `curb test` no host answers, so a handoff within the hours ends
as a callback offer: that tests the fallback. Pass `hours={() => false}` to test the closed path.
To test a call that is put through, fake the `handoff` tool.

A transfer needs a host that dials: KugelAudio does on a hosted phone call, with the conditions in
[Outbound calls and forwarding](https://docs.kugelaudio.com/hosted-agents/outbound-calls), and your
own host can ([a ready one for LiveKit SIP](./sip-trunking.md#put-a-caller-through-to-a-person),
[Host protocol](./host-protocol.md#transfer-on-your-own-host)). In `curb dev` and on a browser
call it is refused, and `<Handoff>` offers a callback.

## Transfer from your own code

On a hosted phone call the agent can put the caller through to another number. The
ready tool lets the model do it; `useTransferCall()` is the same thing for your own code.

```tsx
import { Instruction, TransferCallTool, Tool, useTransferCall } from "curb";

export function Handover() {
  const transfer = useTransferCall();
  return (
    <>
      <Instruction>When the caller asks for a person, call transfer_call.</Instruction>
      <TransferCallTool to="+493012345678" ringTimeoutSeconds={25} />
      <Tool
        name="call_claims_desk"
        description="Put the caller through to the claims desk."
        onCall={async () => {
          const { outcome } = await transfer({
            to: "+493098765432",
            announce: "One moment, I am connecting you to the claims desk.",
          });
          return { ok: outcome === "answered", message: `Transfer: ${outcome}.` };
        }}
      />
    </>
  );
}
```

- `transfer({ to, ringTimeoutSeconds?, announce?, onEnded?, warm? })` resolves
  `{ outcome, code?, message?, transferId?, targetReply? }` with `outcome` one of `answered`,
  `no_answer`, `busy`, `failed`, `refused`, and `declined` for a [warm transfer](#warm-transfer). It never rejects for an outcome; a bad `to`, a
  `ringTimeoutSeconds` outside 10 to 60, a blank `announce` or an `onEnded` that is not one
  ([below](#when-the-person-hangs-up)) throws `TypeError` (on `<TransferCallTool>`, an
  authoring error when it renders).
- The caller never waits in silence. `announce` is said first, in the agent's voice: it
  cannot be interrupted, and the number is dialed only once it has played. Without
  `announce` nothing is said. Then the caller hears a ringback tone (425 Hz, 1 s on, 4 s
  off) until the outcome arrives, whatever it is, or the call ends. Outside a phone call
  nothing plays.
- `answered`: the target is in the call and the agent is handed off: it stops listening
  and speaking. When the target leaves and the caller is still there, the agent takes the
  call back and is told the transfer ended, unless `onEnded` says otherwise (below). The
  caller hanging up ends the call.
- `refused`: nothing was dialed, and one error line in the log names the code.
  `upgrade_required` means the plan has no `outbound-calls` feature;
  `transfer_unsupported_session` means this is not a phone call (a browser session or
  `curb dev`), where transfers never work; `transfer_in_progress`, one transfer at a time.
- `failed` with code `transfer_no_reply`: the host did not answer the request within 20 s,
  or sent no result within the ring time plus 30 s.
- `<TransferCallTool>` takes `to`, and optionally `name` (default `transfer_call`),
  `description`, `ringTimeoutSeconds` and `onEnded`. The model calls it with `announce`, the one
  sentence it says to the caller before connecting ("One moment, I am connecting you to our
  sales team."); a call without one is refused and nobody is dialed, so the model calls
  again with it. The tool tells the model each outcome in plain words ("nobody answered",
  "the line was busy") so it can tell the caller.

A refused transfer comes back as `outcome: "refused"` with a `code`:

| `code` | Why |
|---|---|
| `upgrade_required` | The organization's plan has no outbound calls |
| `transfer_unsupported_session` | Not a phone call (a browser call or the preview) |
| `transfer_unsupported_number` | The call's number is from your own Twilio or Telnyx account |
| `transfer_in_progress` | Another transfer of this call is still ringing |
| `callback_destination_blocked` | The number is outside Germany, Austria and Switzerland, or premium-rate |
| `warm_transfer_unsupported` | A [warm transfer](#warm-transfer) on a call that cannot run one (a speech-to-speech model, a typed session) |
| `consult_unavailable` | A warm transfer, and the host cannot open a consultation room for it |

## Warm transfer

A warm transfer asks the person at the number first, and puts the caller through only when they
say yes. Turn it on with `warm`:

```tsx
<TransferCallTool to="+493012345678" warm />
```

The model then writes two things when it calls the tool: `announce` for the caller, and `brief`
for the person at the number ("Hello, this is the booking assistant. I have a caller about a
damaged parcel; the order number is checked. Can you take the call now?"). From your own code,
pass the brief yourself:

```tsx
const { outcome, targetReply } = await transfer({
  to: "+493012345678",
  announce: "One moment, I am asking a colleague whether they can take your call.",
  warm: { brief: "I have a caller about a damaged parcel. Can you take the call now?" },
});
```

What happens:

1. The caller hears `announce`, then a soft hold tone. The agent neither listens to them nor
   speaks to them until the transfer is over.
2. The number is dialed into a consultation room the caller is not in. When the person answers,
   the agent waits for their greeting, says the brief, and listens.
3. Each reply gets one decision from the model: yes, no, unclear, or a mailbox. The model first
   says what kind of reply it is, and only an answer to the question can be a yes: a greeting or
   an "are you there?" is unclear, whatever word it begins with. A yes beside a greeting ("Yes,
   hello?") is unclear too, so someone who greets and agrees in one breath is asked the short
   question once more. Words the
   person began before the agent's question had played to its end are never taken as a yes, since
   they had not heard it: the agent asks again with a short question, without counting that as
   an unclear reply. A second such yes ends the transfer `failed`, never `declined`. Their yes, in any
   words ("Sure, put them through", "Ja, gerne"), puts the caller through; the agent tells the
   person it is putting the caller through, and once they are with the caller it leaves the
   call. It says nothing to either of them after that and takes no further turn, so it cannot
   say goodbye into their conversation. The call is theirs, and it ends when one of them hangs
   up.
4. Otherwise the person's leg ends and the agent is back with the caller. A no, or a reply that
   is still unclear after the agent asked once more, is `declined`, and the agent says goodbye
   to the person first; a mailbox, nobody answering,
   or no reply within `consultTimeoutSeconds` (default 45, 10 to 120) is `no_answer`; a dial or
   room that fails is `failed`. That time is the person's alone: it starts once the agent's brief
   has played, and it stands still whenever the agent speaks to them or the model reads what
   they said, so only their own silence and words use it up, and a reply given in time always
   counts. The consultation as a whole has a limit too: counted from the person's pickup, it
   ends `no_answer` after `consultTimeoutSeconds` and 40 s more, whatever the agent or the
   model is doing then. A reading the model has not given
   after 4 s is requested a second time, and the first answer of the two that carries a decision
   is taken: a provider can hold one request for seconds while it answers the next at once. That
   costs one more small request, only when the first was slow. When the model still takes longer than
   10 s to read a reply, the agent asks once more; that delay is the model's, never the
   person's answer, so a second one ends the transfer `failed`, not `declined`. The tool tells
   the model what the person said, so it can tell the caller and offer a callback. After a no it
   also tells the model not to transfer to them again in this call, unless the caller asks for it.

If the caller hangs up during the consultation, the person's leg ends too. The result carries
`targetReply`, what the person said, as heard. A warm transfer needs a voice call on a host that
opens consultation rooms ([Host protocol](./host-protocol.md#warm-transfer-on-your-own-host));
elsewhere it is refused with `warm_transfer_unsupported` and nobody is dialed.

On a hosted call the record shows both legs: `curb.transfer_consult_started`, `_answered`,
each `_turn` and `_decision`, and `_ended` with the reason, then `curb.transfer` with `warm: true`.

## When the person hangs up

By default, when the person the call was put through to hangs up and the caller is still
there, the agent takes the call back. That holds for a transfer without `warm`: after a warm
transfer the agent has left the call, so nobody takes it back, and `onEnded` is not used. A
transfer's `onEnded` decides instead:

```tsx
import { TransferCallTool } from "curb";

export function Handover() {
  return (
    <>
      {/* After sales, the call is done. */}
      <TransferCallTool
        name="transfer_sales"
        to="+493011111111"
        onEnded={{ action: "end_call", goodbye: "Thank you for calling. Goodbye!" }}
      />
      {/* After support, the agent continues with its own instruction. */}
      <TransferCallTool
        name="transfer_support"
        to="+493022222222"
        onEnded={{ action: "continue", instruction: "Ask whether support could solve the problem." }}
      />
    </>
  );
}
```

`transfer({ to, onEnded })` takes the same option.

- `{ action: "end_call", goodbye? }` ends the call. `goodbye` is said first, in the agent's
  voice, and cannot be interrupted; without it the call ends at once. A goodbye that fails, or
  has not finished after 20 s, is reported and the call ends anyway.
- `{ action: "continue", instruction? }` gives the call back to the agent. `instruction` says
  what it does next; without it, as without `onEnded`, the agent tells the caller the other
  person left and asks whether it can help with anything else.
- `onEnded` may also be a function, sync or async, that gets `{ to, transferId }` and returns
  a decision, or nothing to continue:
  `onEnded={async () => ((await ticketSolved()) ? { action: "end_call" } : undefined)}`.
- The agent stays quiet until the decision is made. A function that throws, returns
  something else, or takes longer than 5 s is logged and the agent continues, so the caller
  is never left alone. When the caller hangs up, the call ends and `onEnded` is not asked.

## Next steps

- [Complex handoffs](./complex-handoffs.md): hand over by code, to a skill, or with a note.
