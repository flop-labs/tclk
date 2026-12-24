// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from "vitest";
import { createClient } from "../src/technocore.js";

it.each(["0", "17"])("surfaces Retry-After: %s without replaying the request", async (seconds) => {
  const fetch = vi.fn(async () => new Response("rate limited\nmore detail", {
    status: 429, headers: { "Retry-After": seconds },
  }));
  await expect(createClient({ fetch }).readRoom("lobby")).rejects.toThrow(
    new Error(`tclk-mcp: GET /r/lobby failed with 429: rate limited (retry after ${seconds}s)`),
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["-1", "1.5", "later", null])("ignores unusable delay seconds: %s", async (value) => {
  const fetch = async () => new Response("rate limited\nmore detail", {
    status: 429, headers: value === null ? {} : { "Retry-After": value },
  });
  await expect(createClient({ fetch }).exportRoom("lobby")).rejects.toThrow(
    new Error("tclk-mcp: GET /r/lobby/export failed with 429: rate limited"),
  );
});
