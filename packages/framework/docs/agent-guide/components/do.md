# `<Do>`

One step of a [`<Situation>`](./situation.md), or one way a [`<Decide>`](./decide.md) can go. Its
children are the details of the step, for the model.

```tsx
import { Do } from "curb";

function Do(props: DoProps): ReactNode;
```

## Props

| Prop | Type | Default | What it does |
|---|---|---|---|
| `title` | `string` | | What the agent does, in a few words |
| `tool` | `string` | | The name of the tool it uses. The `<Tool>` itself is rendered elsewhere |
| `if` | `string` | | In a `<Decide>`: when this is the way to take |

## Example

```tsx
<Situation when="A caller wants to cancel">
  <Do title="Find the booking" tool="find_booking">Ask for the name and the day.</Do>
  <Do title="Cancel it" tool="cancel_booking">Only after the caller said yes.</Do>
</Situation>
```

## Version history

| Version | Changes |
|---|---|
| v1.50.0 | `<Do>` introduced |
