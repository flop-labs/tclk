// SPDX-License-Identifier: Apache-2.0
//
// The packages already require a Node floor they never declared:
// @noble/curves and @noble/hashes 2.4 — direct dependencies of the root
// and mcp manifests, and of flop/ through @noble/hashes and the workspace
// library — declare `engines.node: ">= 20.19.0"`, the examples and the MCP
// client call the global `fetch`, and tsconfig targets ES2022. Without a
// declaration, an old runtime fails with a cryptic `fetch is not defined`
// instead of an install-time engine warning. This test pins the declared
// floor to the dependency evidence so the two cannot drift apart.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(`${root}${path}`, "utf8");
const manifest = (path: string) => JSON.parse(read(path)) as {
  engines?: { node?: string };
};

const MANIFESTS = ["package.json", "mcp/package.json", "flop/package.json"];
// @noble/curves@2.4.0 and @noble/hashes@2.4.0 both declare ">= 20.19.0"
// (node_modules/@noble/*/package.json; the lockfile records the same).
const FLOOR = ">=20.19.0";

describe("declared Node floor", () => {
  it("is declared identically in every manifest", () => {
    for (const path of MANIFESTS) {
      expect(manifest(path).engines?.node, `${path} engines.node`).toBe(FLOOR);
    }
  });

  it("matches the floor the noble dependencies declare in the lockfile", () => {
    const lock = read("pnpm-lock.yaml");
    for (const pkg of ["@noble/curves@2.4.0", "@noble/hashes@2.4.0"]) {
      const at = lock.indexOf(`'${pkg}':`);
      expect(at, `${pkg} in lockfile`).toBeGreaterThan(-1);
      expect(lock.slice(at, at + 400)).toContain("engines: {node: '>= 20.19.0'}");
    }
  });

  it("is stated in the README quickstart", () => {
    expect(read("README.md")).toContain("20.19");
  });
});
