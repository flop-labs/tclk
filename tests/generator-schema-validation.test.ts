// SPDX-License-Identifier: Apache-2.0
// The schema is the single source the decoder's field contract is generated from, so
// the generator is the front door of that pipeline. A malformed schema must stop it
// with a message naming the defect — never a cryptic TypeError, and never a silently
// broken generated file that reports success.

import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A scratch copy of the generator's inputs, with the schema mutated as given. */
function scratch(mutate: (schema: any) => void): string {
  const dir = mkdtempSync(join(tmpdir(), "tclk-generator-"));
  tempDirs.push(dir);
  cpSync(join(root, "scripts"), join(dir, "scripts"), { recursive: true });
  cpSync(join(root, "schema"), join(dir, "schema"), { recursive: true });
  cpSync(join(root, "SPEC.md"), join(dir, "SPEC.md"));
  cpSync(join(root, "src"), join(dir, "src"), { recursive: true });
  const schemaPath = join(dir, "schema/tclk1-frames.schema.json");
  const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
  mutate(schema);
  writeFileSync(schemaPath, JSON.stringify(schema, null, 2));
  return dir;
}

function run(dir: string, args: string[] = []): { status: number; output: string } {
  try {
    const stdout = execFileSync(
      process.execPath,
      [join(dir, "scripts/generate-frame-fields.mjs"), ...args],
      { cwd: dir, stdio: "pipe", encoding: "utf8" },
    );
    return { status: 0, output: stdout };
  } catch (error: any) {
    return {
      status: typeof error.status === "number" ? error.status : 1,
      output: `${error.stdout ?? ""}${error.stderr ?? ""}`,
    };
  }
}

describe("generate-frame-fields schema validation", () => {
  it("accepts the shipped schema", () => {
    const dir = scratch(() => {});
    expect(run(dir, ["--check"]).status).toBe(0);
  });

  it("refuses a schema whose rail metadata is missing, instead of generating undefined", () => {
    const dir = scratch((schema) => {
      delete schema.$defs.rail["x-tclk-canonicalIds"];
    });
    const result = run(dir);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/x-tclk-canonicalIds/);
    const generated = readFileSync(join(dir, "src/frame-fields.generated.ts"), "utf8");
    expect(generated).not.toContain("= undefined as const");
  });

  it("refuses a required field that properties does not declare", () => {
    const dir = scratch((schema) => {
      schema.$defs.offer.required.push("phantom");
    });
    const result = run(dir);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/phantom/);
  });

  it("refuses a duplicated oneOf frame entry", () => {
    const dir = scratch((schema) => {
      schema.oneOf.push({ $ref: "#/$defs/offer" });
    });
    const result = run(dir);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/duplicate/i);
  });

  it("names a oneOf entry without a $ref instead of crashing on it", () => {
    const dir = scratch((schema) => {
      schema.oneOf[0] = { type: "object" };
    });
    const result = run(dir);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/oneOf/);
    expect(result.output).not.toMatch(/\n\s+at /);
  });

  it("names a $defs entry the oneOf references but the schema does not define", () => {
    const dir = scratch((schema) => {
      delete schema.$defs.offer;
    });
    const result = run(dir);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/offer/);
    expect(result.output).not.toMatch(/\n\s+at /);
  });

  it("reports a missing generated file under --check without a stack trace", () => {
    const dir = scratch(() => {});
    rmSync(join(dir, "src/frame-fields.generated.ts"));
    const result = run(dir, ["--check"]);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/frame-fields\.generated\.ts/);
    expect(result.output).toMatch(/generate:protocol/);
    expect(result.output).not.toMatch(/\n\s+at /);
  });
});
