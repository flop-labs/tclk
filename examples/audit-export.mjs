#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
//
// Reproduce a deal from two byte-exact technocore exports, with no network access.
//
//   node examples/audit-export.mjs offers.jsonl deal.jsonl 0x<contract-id>

import { readFileSync } from "node:fs";

import {
  OFFER_ROOM,
  dealRoom,
  findContractHandshake,
  foldTranscript,
  parseTranscriptExport,
} from "../dist/index.js";

const [offersFile, dealFile, contract] = process.argv.slice(2);
if (!offersFile || !dealFile || !/^0x[0-9a-f]{64}$/.test(contract ?? "")) {
  console.error("usage: audit-export.mjs <offers.jsonl> <deal.jsonl> <0x contract id>");
  process.exit(2);
}

const room = dealRoom(contract);

// A mistyped export path is this tool's most common failure; report it the
// way the usage error above does — name the file, exit 2 — instead of
// letting a raw fs stack trace be the whole answer.
function readExport(file, roomName) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const reason =
      error?.code === "ENOENT" ? "no such file"
      : error?.code === "EISDIR" ? "is a directory"
      : error?.code === "EACCES" ? "permission denied"
      : error instanceof Error ? error.message
      : "unreadable";
    console.error(`audit-export: cannot read ${file}: ${reason}`);
    process.exit(2);
  }
  return parseTranscriptExport(roomName, text);
}

const board = readExport(offersFile, OFFER_ROOM);
const deal = readExport(dealFile, room);

let handshake;
try {
  handshake = findContractHandshake(board, contract);
} catch (error) {
  console.error(error instanceof Error ? error.message : "invalid offer/accept ordering");
  process.exit(1);
}
if (handshake === null) {
  console.error(`no authenticated offer/accept pair for ${contract}`);
  process.exit(1);
}

const folded = foldTranscript([handshake.offer, handshake.accept, ...deal]);
for (const step of folded.steps) {
  const verdict = step.ok ? "ok " : "BAD";
  console.log(`${verdict} ${step.room}#${step.seq} ${step.type ?? "record"}${step.reason ? ` — ${step.reason}` : ""}`);
}

if (folded.state === null) {
  console.error("no authenticated contract could be opened");
  process.exit(1);
}

const terminal = ["claimed", "refunded", "cancelled"].includes(folded.state.status);
console.log(`\nfold → ${folded.state.status}${terminal ? "" : " (not terminal)"}`);
process.exit(terminal ? 0 : 1);
