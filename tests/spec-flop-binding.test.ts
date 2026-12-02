// SPDX-License-Identifier: Apache-2.0
// SPEC §5 normatively describes the shipped FlopRail binding and the flop/ package
// implements it. §9 ("what is deliberately not here") must not contradict that by
// claiming no FLOP-network rail binding exists — an integrator reading §9 alone
// would conclude the rail is unbuilt. AGENTS.md: when spec and code disagree, fix
// the one that is wrong; here §5 and the code agree, and §9 is the stale side.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const spec = readFileSync(new URL("../SPEC.md", import.meta.url), "utf8");
const section9 = spec.slice(spec.indexOf("## 9."));

describe("SPEC FLOP binding", () => {
  it("ships the binding §5 describes", () => {
    const flopManifest = JSON.parse(
      readFileSync(new URL("../flop/package.json", import.meta.url), "utf8"),
    );
    expect(flopManifest.name).toBe("@flop-labs/tclk-flop");
    expect(spec).toContain("binds the hash-lock subset to FLOP");
    expect(spec).toContain("`FlopRail` v1");
  });

  it("does not claim in §9 that the binding does not exist", () => {
    expect(section9).not.toContain("No FLOP-network rail binding");
    expect(section9).not.toMatch(/FLOP-network rail binding \(comes later/);
  });

  it("states in §9 what the FLOP binding does not cover yet", () => {
    expect(section9).toMatch(/hash-lock subset/);
    expect(section9).toMatch(/point locks/);
  });
});
