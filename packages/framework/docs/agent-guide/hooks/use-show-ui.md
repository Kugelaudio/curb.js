# `useShowUi`

Replace or clear the current view of an [embedded UI](../interactive-ui.md).

```ts
import { useShowUi, type UiView } from "curb";

function useShowUi(): (view: UiView | null) => void;
```

Call the returned function from a tool, an effect or a UI action handler.
For example, `show({ view: "orders", selection: "Order 1042", status: "Ready" })`
opens the orders view and selects an item. `show(null)` clears the view.

## Version history

| Version | Changes |
|---|---|
| Unreleased | Introduced |
