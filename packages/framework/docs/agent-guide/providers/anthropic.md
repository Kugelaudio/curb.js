# `anthropic`

An LLM. Key: `ANTHROPIC_API_KEY`.

```ts
import { anthropic } from "curb/providers";

anthropic(model: string): LlmDescriptor;
```

## Example

```tsx
<Agent llm={anthropic("claude-haiku-5-5")} />
```

## Thinking

A caller hears thinking as a pause, so Curb turns it off. Some Claude models cannot turn it off;
Curb runs those at the lowest effort, and [`curb check`](../cli/check.md) warns
`AGENT_MODEL_ALWAYS_THINKS`.

| Model | Thinking off |
|---|---|
| Claude Haiku 5.5, Sonnet 5.5 and earlier, Opus 5 and earlier | Yes |
| Claude Opus 5.5 and 5.6, Sonnet 5.6, Fable 5 and Mythos 5 | No |

## Version history

| Version | Changes |
|---|---|
| v1.41.0 | Claude models that cannot turn thinking off run at the lowest effort |
| v1.2.6 | `anthropic` introduced |
