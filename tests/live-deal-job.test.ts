// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it.each(["constructor", "toString", "unknown"])("rejects unknown live-deal job %s before venue setup", (job) => {
  const result = spawnSync(process.execPath, ["examples/live-deal.mjs", job], {
    encoding: "utf8",
    env: { ...process.env, TECHNOCORE_URL: "invalid" },
  });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(`unknown job '${job}'`);
  expect(result.stdout).toBe("");
});
