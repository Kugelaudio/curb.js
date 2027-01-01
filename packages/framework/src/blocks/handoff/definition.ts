import { compileCallPath, type CallPath } from "../call-path.js";
import { defineBlock } from "../types.js";

export const handoffBlock = defineBlock<CallPath>({
  id: "handoff",
  compile: compileCallPath,
  blueprint: {
    Handoff(node, api) {
      api.emit({ kind: "tool", label: api.attr(node, "name") ?? "handoff", children: [] });
    },
  },
});
