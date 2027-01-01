# `<Situation>`

What the agent does in one situation, as numbered steps with the tool each one uses. The steps are
[`<Do>`](./do.md) and [`<Decide>`](./decide.md). They guide the model and withhold nothing: every tool
stays available. For steps that unlock one after the other, use [`<Procedure>`](./procedure.md).

```tsx
import { Situation } from "curb";

function Situation(props: SituationProps): ReactNode;
```

## Props

| Prop | Type | Default | What it does |
|---|---|---|---|
| `when` | `string` | | What starts it, as a short sentence |
| `summary` | `string` | | What the agent does then, in one sentence |
| `event` | `string` | | The event behind it, shown in the preview |
| `icon` | `string` | | A lucide icon name for the preview |
| `active` | `boolean` | | `true`: it is happening now. `false`: the model does not get the steps, and the preview folds them. Left out: the model gets them and decides by `when` |
| `also` | `string[]` | | Names of tools the agent can use at any point of it |

## Example

```tsx
<Situation when="An email arrives" summary="File its receipt with the right charge." event="email.received" active={trigger === "email"}>
  <Do title="Read the receipts" tool="find_receipts">Read every attachment.</Do>
  <Decide>
    <Do if="One charge clearly fits" title="File it" tool="attach_receipt" />
    <Do if="Nothing clearly fits" title="Leave it to a person" tool="leave_undecided" />
  </Decide>
</Situation>
<Tool def={findReceipts} />
<Tool def={attachReceipt} />
<Tool def={leaveUndecided} />
```

A `tool` is a name: render the `<Tool>` itself beside the situation, as above. In
[the dev view](../preview.md) each step has a button to try its tool.

## Version history

| Version | Changes |
|---|---|
| v1.50.0 | `<Situation>` introduced |
