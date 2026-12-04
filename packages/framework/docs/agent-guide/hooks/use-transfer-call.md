# `useTransferCall`

Puts the caller through to a number from your own code ([Human handoff](../human-handoff.md)).

```ts
import { useTransferCall } from "curb";

function useTransferCall(): (request: TransferCallRequest) => Promise<TransferOutcome>;
```

## Options

| Option | Type | Default | What it does |
|---|---|---|---|
| `to` | `string` | | The number in international format |
| `ringTimeoutSeconds` | `number` | `30` | How long it rings, 10 to 60 seconds |
| `announce` | `string` | none | Said to the caller before it dials |
| `onEnded` | decision or function | the agent takes the call back | What happens when the person hangs up and the caller stays ([When the person hangs up](../human-handoff.md#when-the-person-hangs-up)). Not used with `warm`: the agent has left the call by then |
| `warm` | `{ brief, consultTimeoutSeconds? }` | none | Ask the person at the number first: the agent tells them `brief` and puts the caller through only on their yes. `consultTimeoutSeconds` is 10 to 120, default 45: how long they have to answer once the brief has played, not counting the time the agent speaks or reads a reply ([Warm transfer](../human-handoff.md#warm-transfer)) |

## Returns

`outcome` is `answered`, `declined`, `no_answer`, `busy`, `failed` or `refused`, beside `code`,
`message` and `transferId`. `declined` comes from a warm transfer only: the person said no, or
their answer stayed unclear. A warm transfer also returns `targetReply`, what the person said, as
heard. It never rejects for an outcome, and throws `TypeError` for a bad request.

When a warm transfer resolves `answered`, the agent has left the call: the model takes no further
turn, so what your tool returns after it is recorded and never read. Do what must happen after
the hand-over in your own code, before you return.

## Example

```tsx
function ReachSales() {
  const transfer = useTransferCall();
  return (
    <Tool
      name="reach_sales"
      description="The caller asks for sales."
      onCall={async () => {
        const { outcome } = await transfer({ to: "+493012345678", announce: "One moment." });
        return { ok: outcome === "answered", message: outcome };
      }}
    />
  );
}
```

## Version history

| Version | Changes |
|---|---|
| v1.34.0 | After a warm transfer put the caller through, the agent leaves the call and `onEnded` is not used |
| v1.33.0 | Works on a phone call whose caller number is withheld or unknown |
| v1.32.0 | `warm` option, the `declined` outcome and `targetReply` added |
| v1.15.0 | `onEnded` added |
| v1.9.0 | `useTransferCall` introduced |
