# `<WebSearch>`

A ready tool the model calls to search the web, through KugelAudio's AI gateway on the
project's `KUGELAUDIO_API_KEY`. The gateway searches with its own keys, so the project needs no
search key. Off unless rendered: the model searches only where `<WebSearch />` is, in the agent
or in one skill.

```tsx
import { WebSearch } from "curb";

function WebSearch(props: WebSearchProps): ReactNode;
```

## Props

| Prop | Type | Default | What it does |
|---|---|---|---|
| `name` | `string` | `web_search` | The tool's name |
| `description` | `string` | current facts the model does not know | When the model should search |
| `results` | `number` | `5` | Results per search, 1 to 10. Fewer is quicker to answer from; each search is billed once, whatever the count |
| `maxCallsPerConversation` | `number` | no limit | The most searches in one conversation, as on [`<Tool>`](./tool.md) |

The model sends one `query`. It gets back `{ query, results: [{ title, url, snippet }] }`.

## When a search fails

A search that gets no answer within 10 seconds, or that the gateway refuses (no credit, a rate
limit, an organization it does not serve), returns a failed result that tells the model to answer
from what it knows. The call goes on, and the developer log says why, without the key. An empty
query is refused before anything is searched, so the model sends it again.

## Example

```tsx
<Agent llm={kugelaudio.llm({ model: "auto" })}>
  <WebSearch description="Look up current public information the caller asks about." results={3} maxCallsPerConversation={5} />
</Agent>
```

## Version history

| Version | Changes |
|---|---|
| Unreleased | `<WebSearch>` introduced |
