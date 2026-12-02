// SPDX-License-Identifier: Apache-2.0
//
// The README Quickstart is the first code a new reader runs. It used to
// reference `payerDid`, `payeeDid`, `lockFrame` and `revealFrame` without
// defining any of them, so copying it died on a ReferenceError before the
// first frame. This test extracts the snippet and executes it against the
// built package, so the quickstart cannot drift back into pseudocode.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const readme = readFileSync(`${root}README.md`, "utf8");

/** The Core library quickstart block: the ```ts fence that builds an offer. */
function quickstart(): string {
  const blocks = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!);
  const block = blocks.find((b) => b.includes("makeOffer"));
  if (block === undefined) throw new Error("README quickstart ts block not found");
  return block;
}

describe("README quickstart", () => {
  it("requires the package to be built", () => {
    expect(
      existsSync(new URL("../dist/index.js", import.meta.url)),
      "run `pnpm build` first: the quickstart executes against dist/",
    ).toBe(true);
  });

  it("runs as written and folds to claimed", () => {
    const dist = pathToFileURL(`${root}dist/index.js`).href;
    const program =
      quickstart().replaceAll('"@flop-labs/tclk"', `"${dist}"`) +
      [
        "",
        'if (state.status !== "claimed") {',
        "  console.error(`quickstart ended in ${state.status}, expected claimed`);",
        "  process.exit(3);",
        "}",
        'console.log("quickstart-ok claimed");',
        "",
      ].join("\n");
    const dir = mkdtempSync(join(tmpdir(), "tclk-quickstart-"));
    try {
      const file = join(dir, "quickstart.mjs");
      writeFileSync(file, program);
      const r = spawnSync(process.execPath, [file], { encoding: "utf8", timeout: 30_000 });
      expect(`${r.stdout}\n${r.stderr}`).toContain("quickstart-ok claimed");
      expect(r.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
