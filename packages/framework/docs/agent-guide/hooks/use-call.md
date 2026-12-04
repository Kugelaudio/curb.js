# `useCall`

The call itself: whether it is on a phone line, who placed it, the agent's own number on it, and
whether the carrier verified the caller's number.

```ts
import { useCall } from "curb";

function useCall(): CallInfo;
```

## Returns

| Value | What it is |
|---|---|
| `onPhone` | `true` on a phone line, also when the caller withheld their number |
| `direction` | `"outbound"` when the agent placed the call, `"inbound"` otherwise ([Outbound calls](../outbound-calls.md)) |
| `agentNumber` | The agent's own number on this call: the number that rang, or the one it called from. `undefined` when the host does not say |
| `carrierVerified` | Whether the carrier verified the caller's number, on an inbound phone call whose host says; `undefined` otherwise |

The object stays the same until one of its values changes. It reads the info keys `call.channel`,
`call.direction`, `call.agentNumber` and `call.carrierVerified`. The call's id and scratch directory
are on [`useSession().call`](./use-session.md).

## Example

```tsx
function PhoneStyle() {
  const { onPhone, direction } = useCall();
  if (!onPhone) return null;
  return direction === "outbound"
    ? <Text>You called this person. Say who you are and why you call.</Text>
    : <Text>The caller is on the phone: keep answers short.</Text>;
}
```

## Version history

| Version | Changes |
|---|---|
| v1.33.0 | `useCall` introduced |
