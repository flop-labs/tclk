// SPDX-License-Identifier: Apache-2.0
//
// The README's `tclk_read_room` paragraph is what a reader of the package page
// trusts; the tool description in `src/server.ts` is what a connected client
// trusts. They must not disagree about what a window read hands back: the server
// promises that a malformed envelope is set aside in `malformed` (with its seq and
// reason) rather than failing the read, so the README may not present `records` as
// the whole room.

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const server = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");

function section(text: string, from: string, to: string): string {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start);
  expect(start, `missing ${JSON.stringify(from)}`).toBeGreaterThanOrEqual(0);
  expect(end, `missing ${JSON.stringify(to)} after ${JSON.stringify(from)}`).toBeGreaterThan(start);
  return text.slice(start, end);
}

// Collapse line wrapping so phrase assertions do not depend on where a paragraph
// happens to break.
const unwrap = (text: string) => text.replace(/\s+/g, " ");

const readmeReadRoom = unwrap(section(readme, "`tclk_read_room` returns", "### `tclk_post_frame`"));
const serverReadRoom = unwrap(section(server, '"tclk_read_room"', '"tclk_whoami"'));

describe("mcp/README tclk_read_room contract", () => {
  it("the tool description promises malformed isolation", () => {
    expect(serverReadRoom).toMatch(/malformed/);
    expect(serverReadRoom).toMatch(/seq/);
    expect(serverReadRoom).toMatch(/reason/);
  });

  it("the README read_room section says the same", () => {
    expect(readmeReadRoom).toMatch(/`malformed`/);
    expect(readmeReadRoom).toMatch(/seq/);
    expect(readmeReadRoom).toMatch(/reason/);
  });

  it("the README says records can be a subset and count counts only normalized records", () => {
    expect(readmeReadRoom).toMatch(/subset|set aside/);
    expect(readmeReadRoom).toMatch(/`count` counts only/);
  });

  it("the README keeps the full export's opposite rule", () => {
    expect(readmeReadRoom).toMatch(/full: true/);
    expect(readmeReadRoom).toMatch(/refuses the whole/);
  });
});
