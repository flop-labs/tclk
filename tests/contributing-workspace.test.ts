// SPDX-License-Identifier: Apache-2.0
//
// CONTRIBUTING.md explains why `--include-workspace-root` is not optional:
// the library is the root package, so a plain `pnpm -r` skips it. That
// sentence named `mcp/` as "the only child" long after `flop/` joined the
// workspace, and the same stale sentence sat in the dependabot comment. A
// contributor who believes it misjudges what the recursive build covers.
// This test derives the children from pnpm-workspace.yaml and holds the
// prose to it. (The identical sentence in .github/workflows/ci.yml's
// comment is not asserted here: changing a workflow file needs a
// workflow-scoped token, so that hunk rides separately.)

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(`${root}${path}`, "utf8");

/** Workspace children from pnpm-workspace.yaml (every package but the root). */
function workspaceChildren(): string[] {
  const yaml = read("pnpm-workspace.yaml");
  const packages = yaml.split(/^allowBuilds:/m)[0]!;
  return [...packages.matchAll(/^\s*-\s*'([^']+)'/gm)]
    .map((m) => m[1]!)
    .filter((entry) => entry !== ".");
}

/** Collapse line breaks so a claim split across comment lines still matches. */
const flat = (text: string) => text.replace(/\s+/g, " ");

describe("workspace children prose", () => {
  it("names every workspace child in CONTRIBUTING", () => {
    const contributing = read("CONTRIBUTING.md");
    const children = workspaceChildren();
    expect(children.length).toBeGreaterThan(0);
    for (const child of children) {
      expect(contributing, `CONTRIBUTING never names ${child}/`).toContain(`\`${child}/\``);
    }
  });

  it("nowhere calls one child the only child", () => {
    for (const path of ["CONTRIBUTING.md", ".github/dependabot.yml"]) {
      expect(flat(read(path)), `${path} still says "only child"`).not.toContain("only child");
    }
  });
});
