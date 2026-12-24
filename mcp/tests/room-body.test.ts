// SPDX-License-Identifier: Apache-2.0
import { expect, it } from "vitest";
import { createClient } from "../src/technocore.js";

it("preserves a room stream failure after successful response headers", async () => {
  const failure = new TypeError("connection closed");
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { controller.error(failure); },
  });
  const client = createClient({ fetch: async () => new Response(body) });
  await expect(client.readRoom("lobby")).rejects.toBe(failure);
});

it("still identifies an unreadable JSON document after a complete transfer", async () => {
  const client = createClient({ fetch: async () => new Response("not json") });
  await expect(client.readRoom("lobby")).rejects.toThrow("GET /r/lobby did not return JSON");
});
