// SPDX-License-Identifier: Apache-2.0
// The schema owns the frame field sets and rail registry. This check prevents either the
// generated decoder contract or the normative SPEC table from drifting away unnoticed.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  MAX_FRAME_CHARS, TCLK_PREFIX, canonicalJson, decodeFrame, encodeFrame, makeOffer, offerId,
  validateFrame, type JobRef, type TclkFrame,
} from "../src/index.js";

const root = fileURLToPath(new URL("..", import.meta.url));

const schema = JSON.parse(readFileSync(
  new URL("../schema/tclk1-frames.schema.json", import.meta.url),
  "utf8",
));

const PAYER_DID = "did:key:z6Mk" + "f".repeat(44);
const CONTRACT = "0x" + "11".repeat(32);
const PRESIG_NONCE = "0x02" + "11".repeat(32);

/**
 * Evaluate one schema string leaf against a value, following at most one `$ref`. Every
 * constraint checked below is a string leaf, so `minLength`, `maxLength` and `pattern`
 * are the whole surface this needs; it is deliberately not a general JSON Schema
 * validator. Lengths count Unicode code points, as JSON Schema defines them.
 */
function schemaAdmits(definition: string, field: string, value: string): boolean {
  const property = schema.$defs[definition].properties[field];
  const leaf = property.$ref ? schema.$defs[property.$ref.split("/").at(-1)] : property;
  if (leaf.type !== "string") throw new Error(`${definition}.${field} is not a string leaf`);
  const length = [...value].length;
  if (leaf.minLength !== undefined && length < leaf.minLength) return false;
  if (leaf.maxLength !== undefined && length > leaf.maxLength) return false;
  return leaf.pattern === undefined || new RegExp(leaf.pattern).test(value);
}

/**
 * The wire line for a frame: prefix plus ASCII-escaped canonical JSON, mirroring
 * `encodeFrame` so a length measured here is the length the room cap sees. Used
 * instead of `encodeFrame` where a maximal frame is decode-valid but not emittable
 * (an offer naming 16 legacy rail spellings, say).
 */
function wireLine(frame: TclkFrame): string {
  const escaped = canonicalJson(frame).replace(
    /[\u0080-\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return TCLK_PREFIX + escaped;
}

function offerWithJob(job: JobRef) {
  return () => makeOffer({
    from: PAYER_DID,
    role: "payer",
    amount: "1000000",
    asset: "FLOP",
    lock: "hash",
    rails: ["paper"],
    claimByMs: 1_756_800_000_000,
    refundAfterMs: 1_756_886_400_000,
    expiresMs: 1_756_713_600_000,
    nonce: "9f2c81d04c9e1f7a",
    job,
  });
}

function lockWithPresigScalar(s: string) {
  return { type: "lock", from: PAYER_DID, contract: CONTRACT, rail: "paper", ref: "escrow-1", presig: { nonce: PRESIG_NONCE, s } };
}

describe("protocol schema", () => {
  it("has current generated decoder fields and SPEC documentation", () => {
    expect(() => execFileSync(
      process.execPath,
      ["scripts/generate-frame-fields.mjs", "--check"],
      { cwd: root, stdio: "pipe" },
    )).not.toThrow();
  });

  it("keeps historical duplicate rail arrays decodable under tclk1", () => {
    expect(schema.$defs.offer.properties.rails.uniqueItems).toBeUndefined();
  });

  // SPEC §3 calls this schema "the same artifact the decoder uses" and the package ships
  // it, so an independent implementation validates against the schema rather than against
  // `src/`. A constraint the decoder enforces but the schema omits leaves that
  // implementation emitting frames the reference rejects, which is why both halves are
  // asserted on the same values here.

  it("admits no pre-signature scalar the decoder rejects", () => {
    for (const s of ["0x1", "0x111", `0x${"a".repeat(63)}`]) {
      expect(schemaAdmits("presig", "s", s), `schema admits presig.s ${s}`).toBe(false);
      expect(() => validateFrame(lockWithPresigScalar(s))).toThrow(/presig\.s is malformed/);
    }
    for (const s of ["0x11", `0x${"a".repeat(64)}`]) {
      expect(schemaAdmits("presig", "s", s), `schema rejects presig.s ${s}`).toBe(true);
      expect(() => validateFrame(lockWithPresigScalar(s))).not.toThrow();
    }
  });

  it("admits no job reference the decoder rejects", () => {
    const rejected: ReadonlyArray<[keyof JobRef, string, JobRef]> = [
      ["proto", "A2A", { proto: "A2A", id: "task-3f" }],
      ["proto", "", { proto: "", id: "task-3f" }],
      ["id", "", { proto: "a2a", id: "" }],
      ["context", "", { proto: "a2a", id: "task-3f", context: "" }],
    ];
    for (const [field, value, job] of rejected) {
      expect(schemaAdmits("job", field, value), `schema admits job.${field} ${JSON.stringify(value)}`).toBe(false);
      expect(offerWithJob(job)).toThrow(new RegExp(`job\\.${field}`));
    }
    expect(offerWithJob({ proto: "a2a", id: "task-3f", context: "ctx-1" })).not.toThrow();
  });

  // The frame cap is a property of a frame (SPEC §2: one room message, ≤ 4096 chars),
  // and the encoder and decoder both enforce it. A schema-valid frame the encoder must
  // refuse breaks the schema's promise to independent implementations, so every
  // free-string leaf carries a maxLength and the rails array a maxItems, sized so the
  // worst schema-valid frame — every leaf at its cap, every character an astral code
  // point that ASCII-escaping expands to 12 wire chars — still fits the cap. The
  // decoder's rule is unchanged: the 4096 total still governs replay, so no historical
  // frame changes meaning; the schema simply stops admitting frames nobody can send.
  it("bounds every free-string leaf at the frame cap", () => {
    const capped: ReadonlyArray<[string, string, number, string]> = [
      ["job", "id", 96, "a"],
      ["job", "context", 96, "a"],
      ["offer", "amount", 78, "9"],
      ["lock", "ref", 128, "a"],
      ["reveal", "ref", 128, "a"],
      ["refund", "ref", 128, "a"],
      ["refund", "reason", 160, "a"],
      ["cancel", "reason", 160, "a"],
      ["receipt", "ref", 128, "a"],
      ["heartbeat", "note", 256, "a"],
    ];
    for (const [definition, field, cap, fill] of capped) {
      expect(schemaAdmits(definition, field, fill.repeat(cap)), `${definition}.${field} at cap`).toBe(true);
      expect(schemaAdmits(definition, field, fill.repeat(cap + 1)), `${definition}.${field} past cap`).toBe(false);
    }
    expect(schema.$defs.offer.properties.rails.maxItems).toBe(16);
  });

  it("admits no frame the 4096-char cap refuses", () => {
    const overlong = {
      type: "refund", from: PAYER_DID, contract: CONTRACT, reason: "a".repeat(5000),
    } as TclkFrame;
    expect(schemaAdmits("refund", "reason", "a".repeat(5000))).toBe(false);
    expect(() => encodeFrame(overlong)).toThrow(/exceeds the 4096-char/);
  });

  it("keeps the worst schema-valid frame inside the cap", () => {
    // One astral code point per schema-counted character: the most wire-expensive
    // value a maxLength can admit (two UTF-16 units, each \uXXXX-escaped).
    const astral = (n: number) => "\u{1D11E}".repeat(n);
    const maxMs = Number.MAX_SAFE_INTEGER;
    const offerFields = {
      type: "offer" as const,
      from: PAYER_DID,
      role: "payee" as const,
      amount: "9".repeat(78),
      asset: "A".repeat(32),
      lock: "point" as const,
      rails: Array.from({ length: 16 }, (_, i) => `r${i}`.padEnd(64, "a")),
      claimByMs: maxMs - 1,
      refundAfterMs: maxMs,
      expiresMs: maxMs,
      paymentKey: "0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
      job: { proto: "a".repeat(32), id: astral(96), context: astral(96) },
      nonce: "a".repeat(64),
    };
    const maximal: TclkFrame[] = [
      { ...offerFields, id: offerId(offerFields) },
      {
        type: "lock", from: PAYER_DID, contract: CONTRACT, rail: "a".repeat(64),
        ref: astral(128), presig: { nonce: PRESIG_NONCE, s: `0x${"ab".repeat(32)}` },
      },
      { type: "reveal", from: PAYER_DID, contract: CONTRACT, ref: astral(128), secret: CONTRACT },
      { type: "refund", from: PAYER_DID, contract: CONTRACT, ref: astral(128), reason: astral(160) },
      { type: "cancel", from: PAYER_DID, contract: CONTRACT, reason: astral(160) },
      {
        type: "receipt", from: PAYER_DID, contract: CONTRACT, outcome: "cancelled",
        rail: "a".repeat(64), ref: astral(128),
      },
      {
        type: "heartbeat", from: PAYER_DID, contract: CONTRACT,
        nonce: "a".repeat(64), note: astral(256),
      },
    ];
    for (const frame of maximal) {
      const line = wireLine(frame);
      expect(line.length, `${frame.type} maximal line`).toBeLessThanOrEqual(MAX_FRAME_CHARS);
      expect(decodeFrame(line)).toEqual(frame);
    }
  });
});
