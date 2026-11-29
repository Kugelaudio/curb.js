import { Agent, GlobalTools, Mcp, SystemPrompt, defineAgent } from "../../../../index.js";

/**
 * TEST-ONLY: an agent that declares the orders MCP server (`mcpServers`) and offers its tools at
 * the agent level, so a test can tell which of its calls connect to it. The server's URL is the
 * test's local server (`ORDERS_MCP_URL`).
 */
function OrdersApp() {
  return (
    <Agent>
      <SystemPrompt>You help customers with their orders.</SystemPrompt>
      <GlobalTools>
        <Mcp id="orders" />
      </GlobalTools>
    </Agent>
  );
}

export const agent = defineAgent({
  app: OrdersApp,
  mcpServers: [{ id: "orders", url: process.env.ORDERS_MCP_URL ?? "http://127.0.0.1:9/mcp", auth: { kind: "none" } }],
});
