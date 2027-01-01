import { compileCallPath, type CallPath } from "../call-path.js";
import { defineBlock } from "../types.js";

export const transferCallBlock = defineBlock<CallPath>({
  id: "transfer-call",
  compile: compileCallPath,
  blueprint: {
    TransferCallTool(node, api) {
      api.emit({ kind: "tool", label: api.attr(node, "name") ?? "transfer_call", children: [] });
    },
  },
});
