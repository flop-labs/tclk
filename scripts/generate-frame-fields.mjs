#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Generate the decoder's field contract and SPEC table from the tclk/1 JSON Schema.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const schemaPath = join(root, "schema/tclk1-frames.schema.json");
const generatedPath = join(root, "src/frame-fields.generated.ts");
const specPath = join(root, "SPEC.md");

/**
 * A schema defect, named in one line. The schema is the single source this generator
 * turns into the decoder's field contract, so a malformed schema must stop here with
 * the cause named — never a cryptic TypeError from deep in the generation, and never
 * a silently broken generated file (`= undefined as const`) that reports success.
 */
function fail(message) {
  throw new Error(message);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readText(path, what) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      fail(`${what} is missing (${path}); run pnpm generate:protocol`);
    }
    fail(`cannot read ${what} (${path}): ${error instanceof Error ? error.message : error}`);
  }
}

function loadSchema() {
  let schema;
  try {
    schema = JSON.parse(readText(schemaPath, "schema/tclk1-frames.schema.json"));
  } catch (error) {
    if (error instanceof SyntaxError) {
      fail(`schema/tclk1-frames.schema.json is not valid JSON: ${error.message}`);
    }
    throw error;
  }
  if (!isRecord(schema)) fail("schema must be a JSON object");
  return schema;
}

/**
 * Check the schema has the shape generation relies on, and return the frame names in
 * oneOf order. Every check names the offending entry so a schema edit that breaks the
 * pipeline points at itself.
 */
function validateSchema(schema) {
  if (!Array.isArray(schema.oneOf) || schema.oneOf.length === 0) {
    fail("schema oneOf must be a non-empty array of frame $refs");
  }
  if (!isRecord(schema.$defs)) fail("schema $defs must be an object");

  const frameNames = [];
  const seen = new Set();
  schema.oneOf.forEach((entry, index) => {
    if (!isRecord(entry) || typeof entry.$ref !== "string") {
      fail(`schema oneOf[${index}] must be an object with a $ref string`);
    }
    const match = /^#\/\$defs\/([^/]+)$/.exec(entry.$ref);
    if (match === null) {
      fail(`schema oneOf[${index}] $ref ${JSON.stringify(entry.$ref)} does not name a $defs entry`);
    }
    const name = match[1];
    if (seen.has(name)) fail(`schema oneOf lists frame ${JSON.stringify(name)} more than once (duplicate)`);
    seen.add(name);
    frameNames.push(name);
  });

  for (const name of frameNames) {
    const definition = schema.$defs[name];
    if (!isRecord(definition)) {
      fail(`schema oneOf references $defs/${name}, which the schema does not define`);
    }
    if (!isRecord(definition.properties)) {
      fail(`schema $defs/${name}.properties must be an object`);
    }
    if (!Array.isArray(definition.required)) {
      fail(`schema $defs/${name}.required must be an array`);
    }
    for (const field of definition.required) {
      if (typeof field !== "string" || !Object.hasOwn(definition.properties, field)) {
        fail(
          `schema $defs/${name}.required names ${JSON.stringify(field)}, ` +
          `which $defs/${name}.properties does not declare`,
        );
      }
    }
  }

  const rail = schema.$defs.rail;
  if (!isRecord(rail)) fail("schema $defs/rail is missing; the rail registry metadata lives there");
  if (typeof rail.pattern !== "string" || rail.pattern === "") {
    fail("schema $defs/rail.pattern must be a non-empty string");
  }
  const canonicalPattern = rail["x-tclk-canonicalPattern"];
  if (typeof canonicalPattern !== "string" || canonicalPattern === "") {
    fail("schema $defs/rail x-tclk-canonicalPattern must be a non-empty string");
  }
  let canonical;
  try {
    canonical = new RegExp(canonicalPattern);
  } catch {
    fail(`schema $defs/rail x-tclk-canonicalPattern ${JSON.stringify(canonicalPattern)} is not a valid pattern`);
  }
  const canonicalIds = rail["x-tclk-canonicalIds"];
  if (!Array.isArray(canonicalIds) || canonicalIds.length === 0) {
    fail("schema $defs/rail x-tclk-canonicalIds must be a non-empty array");
  }
  for (const id of canonicalIds) {
    if (typeof id !== "string" || !canonical.test(id)) {
      fail(
        `schema $defs/rail x-tclk-canonicalIds entry ${JSON.stringify(id)} ` +
        `does not match x-tclk-canonicalPattern`,
      );
    }
  }
  const aliases = rail["x-tclk-aliases"];
  if (!isRecord(aliases)) fail("schema $defs/rail x-tclk-aliases must be an object");
  for (const [alias, target] of Object.entries(aliases)) {
    if (typeof target !== "string" || !canonicalIds.includes(target)) {
      fail(
        `schema $defs/rail x-tclk-aliases[${JSON.stringify(alias)}] names ` +
        `${JSON.stringify(target)}, which is not a canonical rail id`,
      );
    }
  }

  return frameNames;
}

function main() {
  const schema = loadSchema();
  const frameNames = validateSchema(schema);

  const fields = Object.fromEntries(frameNames.map((name) => {
    const definition = schema.$defs[name];
    return [name, {
      allowed: Object.keys(definition.properties),
      required: definition.required,
    }];
  }));

  const generated = `// SPDX-License-Identifier: Apache-2.0\n` +
    `// Generated by scripts/generate-frame-fields.mjs from schema/tclk1-frames.schema.json.\n` +
    `// Do not edit by hand.\n\n` +
    `export const FRAME_FIELDS = ${JSON.stringify(fields, null, 2)} as const;\n\n` +
    `export const TCLK1_RAIL_PATTERN = ${JSON.stringify(schema.$defs.rail.pattern)};\n` +
    `export const CANONICAL_RAIL_ID_PATTERN = ${JSON.stringify(schema.$defs.rail["x-tclk-canonicalPattern"])};\n\n` +
    `export const CANONICAL_RAIL_IDS = ${JSON.stringify(schema.$defs.rail["x-tclk-canonicalIds"], null, 2)} as const;\n\n` +
    `export const RAIL_ID_ALIASES = ${JSON.stringify(schema.$defs.rail["x-tclk-aliases"], null, 2)} as const;\n`;

  const rows = frameNames.map((name) => {
    const definition = fields[name];
    const required = definition.required.map((field) => `\`${field}\``).join(", ");
    const optionalFields = definition.allowed.filter((field) => !definition.required.includes(field));
    const optional = optionalFields.length === 0
      ? "—"
      : optionalFields.map((field) => `\`${field}\``).join(", ");
    return `| \`${name}\` | ${required} | ${optional} |`;
  });
  const table = [
    "<!-- BEGIN GENERATED FRAME FIELDS -->",
    "| frame | required fields | optional fields |",
    "|---|---|---|",
    ...rows,
    "<!-- END GENERATED FRAME FIELDS -->",
  ].join("\n");

  const spec = readText(specPath, "SPEC.md");
  const nextSpec = spec.replace(
    /<!-- BEGIN GENERATED FRAME FIELDS -->[\s\S]*?<!-- END GENERATED FRAME FIELDS -->/,
    table,
  );
  if (nextSpec === spec && !spec.includes(table)) {
    fail("SPEC.md has no generated frame-field markers");
  }

  if (process.argv.includes("--check")) {
    if (readText(generatedPath, "src/frame-fields.generated.ts") !== generated || spec !== nextSpec) {
      console.error("generated protocol fields are stale; run pnpm generate:protocol");
      process.exit(1);
    }
  } else {
    writeFileSync(generatedPath, generated);
    writeFileSync(specPath, nextSpec);
  }
}

try {
  main();
} catch (error) {
  console.error(`generate-frame-fields: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
