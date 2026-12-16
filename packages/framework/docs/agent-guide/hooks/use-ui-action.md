# `useUiAction`

Handle a named action from an [embedded UI](../interactive-ui.md) without starting a voice turn.

```ts
import { useUiAction, z } from "curb";

function useUiAction<S extends z.ZodType>(
  name: string, schema: S, onAction: (payload: z.output<S>) => unknown,
): void;
```

The handler stays registered while its component is mounted. The schema validates the payload
before the handler runs. The browser receives acknowledgement once the handler settles.

For example, `useUiAction("select", z.object({ id: z.string() }), ({ id }) => select(id))`
handles a selection from a custom browser control.

## Version history

| Version | Changes |
|---|---|
| Unreleased | Introduced |
