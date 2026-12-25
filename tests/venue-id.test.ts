// SPDX-License-Identifier: Apache-2.0
import { expect, it } from "vitest";
import { dealRoom, stateNote } from "../src/technocore.js";

const id = `0x${"01".repeat(32)}`;

it("does not construct empty venue names from a list containing a contract id", () => {
  const list = [id] as unknown as string;
  expect(() => dealRoom(list)).toThrow(/malformed contract id/);
  expect(() => stateNote(list)).toThrow(/malformed contract id/);
});

it("keeps the contract prefix for string ids", () => {
  expect(dealRoom(id)).toBe("mb-p-tclk-0101010101010101");
  expect(stateNote(id)).toEqual({ ns: "tclk-01", key: "01010101010101" });
});
