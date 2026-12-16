import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { REVIEW_OPTIONS } from "./cli/review.js";
import { MCP_COMMANDS } from "./cli/mcp.js";
import { TEST_OPTIONS } from "./cli/test.js";
import { cachedCompilerHost } from "./cli/typecheck.js";

/**
 * What a project can reach: every entry point's exported names, every CLI command, and the
 * options of `curb upgrade`, `curb test` and `curb review`. A
 * change to public-api.txt is a change to what projects depend on. Adding a line is a
 * feature; removing or renaming one breaks projects, so it needs `feat(framework)!:`.
 * After a deliberate change, run `npx vitest run --project api -u` and commit the file.
 */
const root = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
  exports: Record<string, string>;
};

function entryPoints(): [string, string][] {
  return Object.entries(manifest.exports)
    .filter(([, file]) => /\.tsx?$/.test(file))
    .map(([name, file]) => [name, resolve(root, file)]);
}

function exportedNames(): string[] {
  const entries = entryPoints();
  const { config } = ts.readConfigFile(resolve(root, "tsconfig.json"), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, root);
  const programOptions = {
    ...options,
    noEmit: true,
    noLib: true,
    types: [],
    skipLibCheck: true,
    skipDefaultLibCheck: true,
  };
  const host = cachedCompilerHost(ts, programOptions, "/__never__");
  // Exporting names from the framework's own entry points never needs external node_modules .d.ts files.
  const origGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) =>
    fileName.includes("/node_modules/") || fileName.includes("\\node_modules\\")
      ? undefined
      : origGetSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
  host.fileExists = (fileName) =>
    !fileName.includes("/node_modules/") && !fileName.includes("\\node_modules\\") && ts.sys.fileExists(fileName);
  const program = ts.createProgram(entries.map(([, file]) => file), programOptions, host);
  const checker = program.getTypeChecker();
  return entries.flatMap(([name, file]) => {
    const module = checker.getSymbolAtLocation(program.getSourceFile(file)!)!;
    return checker.getExportsOfModule(module).map((symbol) => `${name} ${symbol.name}`);
  });
}

function cliCommands(): string[] {
  const main = readFileSync(resolve(root, "src/cli/main.ts"), "utf8");
  const table = main.slice(main.indexOf("const commands:"), main.indexOf("const run = command"));
  return [...table.matchAll(/^ {2}(\w+)[,:]/gm)].map((match) => `curb ${match[1]}`);
}

function upgradeFlags(): string[] {
  const upgrade = readFileSync(resolve(root, "src/cli/upgrade.ts"), "utf8");
  return [...upgrade.matchAll(/args\.includes\("(--[a-z]+)"\)/g)].map((match) => `curb upgrade ${match[1]}`);
}

function testOptions(): string[] {
  return [
    ...TEST_OPTIONS.map((option) => `curb test ${option}`),
    ...REVIEW_OPTIONS.map((option) => `curb review ${option}`),
    ...MCP_COMMANDS.map((command) => `curb mcp ${command}`),
  ];
}

it("the public API changes only on purpose", async () => {
  const lines = [...exportedNames(), ...cliCommands(), ...upgradeFlags(), ...testOptions()].sort();
  expect(lines.length).toBeGreaterThan(100);
  await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot("public-api.txt");
}, 120_000);
