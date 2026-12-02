// SPDX-License-Identifier: Apache-2.0
//
// The curl flow in examples/htlc-walkthrough.md must post each frame in the
// room SPEC §2 binds it to: offer/accept in `tclk-offers`, everything from
// `lock` onward in the contract's derived deal room. A fold rejects a valid
// frame in the wrong room, so a walkthrough that posts to a demo room
// teaches a deal its own audit step cannot fold. The deal room is
// signed-only and unlisted but NOT confidential (SPEC §2: anyone who read
// the board derives its name), so the page must not call it private.
//
// Scope: the curl sections only. The MCP section's rooms and arguments are
// rewritten by #50; this test pins the curl flow #50 leaves in `tclk-demo`.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const md = readFileSync(`${root}examples/htlc-walkthrough.md`, "utf8");
const curlPart = md.split("## The same flow via the MCP tools")[0]!;

/** Rooms named by the curl commands, in order of appearance. */
function curlRooms(text: string): string[] {
  return [...text.matchAll(/technocore\.chat\/r\/([A-Za-z0-9-]+)/g)].map((m) => m[1]!);
}

/** The contract id the walkthrough's lock frame names (illustrative ids included). */
function walkthroughContract(text: string): string {
  const m = /FRAME='tclk1 \{[^']*"contract":"(0x[0-9a-f]+)"[^']*"type":"lock"/.exec(text);
  if (m === null) throw new Error("walkthrough lock frame not found");
  return m[1]!;
}

/** SPEC §2 derivation: `mb-p-tclk-<first 16 hex of contract id>`. */
function specDealRoom(contract: string): string {
  return `mb-p-tclk-${contract.slice(2, 18)}`;
}

describe("walkthrough curl rooms follow the SPEC §2 binding", () => {
  it("posts the offer and the accept in tclk-offers, never a demo room", () => {
    expect(curlPart).not.toContain("tclk-demo");
    const rooms = curlRooms(curlPart);
    // Offer POST, board read, accept POST — the first three room uses.
    expect(rooms.slice(0, 3)).toEqual(["tclk-offers", "tclk-offers", "tclk-offers"]);
  });

  it("posts lock, reveal and refund in the derived deal room", () => {
    const expected = specDealRoom(walkthroughContract(curlPart));
    const rooms = curlRooms(curlPart);
    expect(rooms.slice(3)).toEqual([expected, expected, expected]);
  });

  it("writes to the signed-only deal room through the signed lane", () => {
    // The unsigned `say/<nick>/` lane cannot write into a signed-only room.
    expect(curlPart).not.toContain("/say/");
    const dealBlocks = curlPart.split("## 3.")[1]!;
    expect(dealBlocks).toContain("did:");
    expect(dealBlocks).toContain("sig:");
    expect(dealBlocks).toContain("nonce:");
  });

  it("does not call the deal room private", () => {
    expect(md).not.toMatch(/private mailbox/i);
    expect(md).toContain("not confidential");
  });
});
