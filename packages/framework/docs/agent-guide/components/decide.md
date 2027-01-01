# `<Decide>`

A step of a [`<Situation>`](./situation.md) that can go several ways: one [`<Do if="...">`](./do.md)
per way.

```tsx
import { Decide } from "curb";

function Decide(props: DecideProps): ReactNode;
```

## Props

| Prop | Type | Default | What it does |
|---|---|---|---|
| `title` | `string` | `Decide` | The name of the step |

## Example

```tsx
<Situation when="A caller wants an appointment">
  <Do title="Look for a free time" tool="find_times" />
  <Decide>
    <Do if="A time suits the caller" title="Book it" tool="book" />
    <Do if="Nothing suits" title="Offer a callback" tool="request_callback" />
  </Decide>
</Situation>
```

## Version history

| Version | Changes |
|---|---|
| v1.50.0 | `<Decide>` introduced |
