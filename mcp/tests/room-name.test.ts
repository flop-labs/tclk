// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from "vitest";
import { assertRoomName, createClient } from "../src/technocore.js";

it("does not coerce non-string room names from JavaScript callers", async () => {
  const fetch = vi.fn(async () => new Response(""));
  const client = createClient({ fetch });
  for (const value of [undefined, null, true, 12, ["lobby"]]) {
    const room = value as unknown as string;
    expect(() => assertRoomName(room)).toThrow(/bad room name/);
    await expect(client.exportRoom(room)).rejects.toThrow(/bad room name/);
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(assertRoomName("12")).toBe("12");
});
