import type { McpServerSummary } from "../mcp/manager.js";

/**
 * Where to look for an MCP server's icon, best first: the one it sent about itself, then the icon
 * of the site it runs on, then of the site above it (`mcp.linear.app` has none, `linear.app` does).
 * No icon service is asked, so nobody else learns which servers a project uses.
 */
export function serverIconSources(server: Pick<McpServerSummary, "url" | "iconUrl">): string[] {
  const sources = server.iconUrl ? [server.iconUrl] : [];
  let url: URL;
  try {
    url = new URL(server.url ?? "");
  } catch {
    return sources;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return sources;
  sources.push(`${url.origin}/favicon.ico`);
  const labels = url.hostname.split(".");
  const isAddress = /^[\d.]+$/.test(url.hostname) || url.hostname.includes(":");
  if (url.protocol === "https:" && !url.port && !isAddress && labels.length > 2) {
    sources.push(`https://${labels.slice(1).join(".")}/favicon.ico`);
  }
  return sources;
}
