import { describe, expect, it } from "vitest";
import { serverIconSources } from "./server-icon.js";

describe("serverIconSources", () => {
  it("tries the server's own icon, then its site, then the site above it", () => {
    expect(serverIconSources({ url: "https://mcp.linear.app/mcp", iconUrl: "https://cdn.example/icon.svg" })).toEqual([
      "https://cdn.example/icon.svg",
      "https://mcp.linear.app/favicon.ico",
      "https://linear.app/favicon.ico",
    ]);
  });

  it("stays on the host itself when nothing public is above it", () => {
    expect(serverIconSources({ url: "https://example.com/mcp" })).toEqual(["https://example.com/favicon.ico"]);
    expect(serverIconSources({ url: "http://127.0.0.1:4000/mcp" })).toEqual(["http://127.0.0.1:4000/favicon.ico"]);
    expect(serverIconSources({ url: "http://localhost:4000/mcp" })).toEqual(["http://localhost:4000/favicon.ico"]);
  });

  it("has nothing to try for a server without an address", () => {
    expect(serverIconSources({})).toEqual([]);
  });
});
