// SPDX-License-Identifier: Apache-2.0
//
// examples/audit-export.mjs already reports a bad invocation cleanly
// (usage line, exit 2), but a missing export file — the most common
// mistake with an offline audit tool, a mistyped path — died with a raw
// Node stack trace. The tool now names the file it could not read and
// exits 2, the same shape as its usage error.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const CONTRACT = "0x" + "11".repeat(32);

function run(offers: string, deal: string) {
  const r = spawnSync(
    process.execPath,
    ["examples/audit-export.mjs", offers, deal, CONTRACT],
    { cwd: root, encoding: "utf8", timeout: 30_000 },
  );
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe("examples/audit-export.mjs file errors", () => {
  it("requires the package to be built", () => {
    expect(
      existsSync(new URL("../dist/index.js", import.meta.url)),
      "run `pnpm build` first: audit-export imports dist/",
    ).toBe(true);
  });

  it("names a missing offers file instead of printing a stack trace", () => {
    const { status, out } = run("no-such-offers.jsonl", "no-such-deal.jsonl");
    expect(status).toBe(2);
    expect(out).toContain("no-such-offers.jsonl");
    expect(out).not.toMatch(/\n\s+at\s/);
    expect(out).not.toContain("node:internal");
  });

  it("names a missing deal file when the offers file exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "tclk-audit-"));
    try {
      const offers = join(dir, "offers.jsonl");
      writeFileSync(offers, "");
      const { status, out } = run(offers, "no-such-deal.jsonl");
      expect(status).toBe(2);
      expect(out).toContain("no-such-deal.jsonl");
      expect(out).not.toMatch(/\n\s+at\s/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
