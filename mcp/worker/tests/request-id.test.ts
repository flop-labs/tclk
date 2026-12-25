// SPDX-License-Identifier: Apache-2.0
import { RequestIdSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect, it } from "vitest";
import { handleRequest } from "../src/worker.js";

it.each([null, 0.5, Number.MAX_SAFE_INTEGER + 1, 0, -1, "9007199254740993"])(
  "matches the stdio SDK for request id %j", async (id) => {
    const response = await handleRequest(new Request("https://example.org/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id }),
    }), {});
    const reply = await response.json();
    if (RequestIdSchema.safeParse(id).success) {
      expect(response.status).toBe(200);
      expect(reply).toEqual({ jsonrpc: "2.0", id, result: {} });
    } else {
      expect(response.status).toBe(400);
      expect(reply).toMatchObject({ id: null, error: { code: -32600 } });
    }
  },
);
