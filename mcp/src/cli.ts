#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
//
// `tclk-mcp` over stdio. stdout is the MCP transport — nothing else may write to it, so
// the one diagnostic here goes to stderr.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createServer } from "./server.js";

async function main(): Promise<void> {
  if (process.argv[2] === "--help" || process.argv[2] === "-h") {
    process.stderr.write(`Usage: tclk-mcp [-h | --help]

Without arguments, start the MCP server over stdio.
Optional environment variables:
  TECHNOCORE_URL          Venue base URL (default: https://technocore.chat)
  TECHNOCORE_SIGNING_KEY  Transport identity for signed posts
  TCLK_PAYMENT_KEY        Payment key for adaptor pre-signatures
`);
    return;
  }
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  process.stderr.write(`tclk-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
