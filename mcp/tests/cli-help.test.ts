// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

it.each(["-h", "--help"])("%s prints usage instead of consuming MCP requests", (flag) => {
  const result = spawnSync(process.execPath, [cli, flag], {
    env: { ...process.env, TECHNOCORE_URL: "https://example.invalid/private" },
    input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Usage: tclk-mcp");
  expect(result.stderr).toContain("TECHNOCORE_URL");
  expect(result.stderr).not.toContain("example.invalid");
});
