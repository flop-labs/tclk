// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.each(["offers.jsonl", "deal.jsonl"])("identifies a malformed row in %s", (broken) => {
  const dir = mkdtempSync(join(tmpdir(), "tclk-jsonl-"));
  try {
    const paths = ["offers.jsonl", "deal.jsonl"].map((name) => {
      const path = join(dir, name);
      writeFileSync(path, name === broken ? "\nnot-json\n" : "");
      return path;
    });
    const result = spawnSync(process.execPath,
      ["examples/audit-export.mjs", ...paths, `0x${"01".repeat(32)}`], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe(`audit-export: ${join(dir, broken)}: tclk: transcript export line 2 is not JSON`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
