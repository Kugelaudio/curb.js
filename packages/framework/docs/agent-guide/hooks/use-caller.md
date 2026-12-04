# `useCaller`

Who is on the other end of a phone call: their number when it is a real one, and whether they
withheld it ([Knowing the caller](../knowing-the-caller.md#the-callers-number)).

```ts
import { useCaller } from "curb";

function useCaller(): CallerInfo;
```

## Returns

| Value | What it is |
|---|---|
| `phoneNumber` | The number the person on the phone is calling from, only when it is a real one. `undefined` when they withheld it, when it is unknown, and off the phone |
| `phoneNumberWithheld` | `true` when the caller withheld their number. The call is still a phone call |

The object stays the same until one of its values changes. It reads the info keys
`caller.phoneNumber` and `caller.phoneNumberWithheld`, set by your host's `call` block or, on the
LiveKit worker, by the phone line. A number is what the phone line says, not proof of identity:
check [`useCall().carrierVerified`](./use-call.md) before you treat it as one.

## Example

```tsx
function CallerNumber() {
  const { phoneNumber, phoneNumberWithheld } = useCaller();
  if (phoneNumber) return <Text>The caller is calling from {phoneNumber}.</Text>;
  if (phoneNumberWithheld) return <Text>The caller withheld their number. To call back, ask for one.</Text>;
  return null;
}
```

## Version history

| Version | Changes |
|---|---|
| v1.33.0 | `useCaller` introduced |
