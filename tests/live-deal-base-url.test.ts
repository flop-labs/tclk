// SPDX-License-Identifier: Apache-2.0
//
// examples/live-deal.mjs builds every venue URL as `${BASE}/r/...` and
// `${BASE}/kv/...`. A TECHNOCORE_URL with a trailing slash — the spelling a
// copied browser URL usually has — therefore produced `//r/...` paths and
// the whole run failed against a venue that was fine. The script now
// normalizes the base once, at startup.
//
// The venue here is a loopback server that refuses the first request, so
// the script stops after one write attempt and no shared venue is touched.
// What is pinned is the path that attempt used.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

let server: Server;
let port = 0;
const paths: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    paths.push(req.url ?? "");
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("room limit is the cap\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  port = address.port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Run the example against the loopback venue; resolve with its output. */
function run(base: string): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["examples/live-deal.mjs"], {
      cwd: root,
      env: { ...process.env, TECHNOCORE_URL: base },
    });
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`live-deal did not exit; output so far:\n${out}`));
    }, 30_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, out });
    });
  });
}

describe("examples/live-deal.mjs TECHNOCORE_URL normalization", () => {
  it("requires the packages to be built", () => {
    expect(
      existsSync(new URL("../dist/index.js", import.meta.url)) &&
        existsSync(new URL("../mcp/dist/signing.js", import.meta.url)),
      "run `pnpm -r --include-workspace-root build` first: live-deal imports dist/",
    ).toBe(true);
  });

  it("tolerates a trailing slash without doubling it in request paths", async () => {
    paths.length = 0;
    const { out } = await run(`http://127.0.0.1:${port}/`);
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) {
      expect(p).not.toContain("//");
      expect(p.startsWith("/kv/") || p.startsWith("/r/")).toBe(true);
    }
    // The venue line prints the normalized base the requests actually used.
    expect(out).toContain(`venue    http://127.0.0.1:${port}\n`);
  });

  it("tolerates repeated trailing slashes", async () => {
    paths.length = 0;
    await run(`http://127.0.0.1:${port}///`);
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(p).not.toContain("//");
  });
});
