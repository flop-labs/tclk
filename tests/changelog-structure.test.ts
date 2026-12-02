// SPDX-License-Identifier: Apache-2.0
//
// CHANGELOG.md declares Keep a Changelog 1.0.0 at the top of the file. That
// format gives each release one section per change type; `[Unreleased]`
// carried `### Fixed` twice, so a release fold (or any tool parsing the
// file by heading) saw two competing Fixed sections. This test pins the
// structure the file claims: no duplicated `###` heading inside a release,
// and the Unreleased sections in Keep a Changelog order.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const changelog = readFileSync(`${root}CHANGELOG.md`, "utf8");

/** Release name -> its `###` headings, in file order. */
function releaseSections(text: string): Map<string, string[]> {
  const releases = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of text.split("\n")) {
    const release = /^## (.+)$/.exec(line);
    if (release !== null) {
      current = [];
      releases.set(release[1]!, current);
      continue;
    }
    const section = /^### (.+)$/.exec(line);
    if (section !== null && current !== null) current.push(section[1]!);
  }
  return releases;
}

describe("CHANGELOG structure", () => {
  it("has no duplicated section heading inside a release", () => {
    for (const [release, sections] of releaseSections(changelog)) {
      expect(new Set(sections).size, `${release} repeats a section`).toBe(sections.length);
    }
  });

  it("keeps Unreleased sections in Keep a Changelog order", () => {
    const unreleased = releaseSections(changelog).get("[Unreleased]");
    expect(unreleased).toBeDefined();
    const order = ["Added", "Changed", "Deprecated", "Removed", "Fixed", "Security"];
    const present = order.filter((name) => unreleased!.includes(name));
    expect(unreleased).toEqual(present);
  });
});
