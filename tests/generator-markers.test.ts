// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const begin = "<!-- BEGIN GENERATED FRAME FIELDS -->";
const end = "<!-- END GENERATED FRAME FIELDS -->";

it.each([
  ["nested start", `${begin}\nKeep this paragraph.\n${begin}\n${end}`],
  ["extra end", `${begin}\n${end}\n${end}`],
  ["two tables", `${begin}\n${end}\n${begin}\n${end}`],
])("refuses ambiguous SPEC markers before writing either file: %s", (_, spec) => {
  const dir = mkdtempSync(join(tmpdir(), "tclk-spec-"));
  try {
    for (const folder of ["scripts", "schema", "src"]) mkdirSync(join(dir, folder));
    const script = "scripts/generate-frame-fields.mjs";
    for (const file of [script, "schema/tclk1-frames.schema.json"]) {
      copyFileSync(new URL(`../${file}`, import.meta.url), join(dir, file));
    }
    const generated = join(dir, "src/frame-fields.generated.ts");
    const document = join(dir, "SPEC.md");
    writeFileSync(document, spec);
    writeFileSync(generated, "original");
    const result = spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("SPEC.md");
    expect(readFileSync(document, "utf8")).toBe(spec);
    expect(readFileSync(generated, "utf8")).toBe("original");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
