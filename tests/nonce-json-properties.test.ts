// SPDX-License-Identifier: Apache-2.0
//
// Property-based tests for exact large-nonce preservation in JSON and transcript
// parsing across both native reviver-context and fallback regex paths (#78, #82).
// Deterministic seeded PRNG, zero extra dependencies.

import { ed25519 } from "@noble/curves/ed25519.js";
import { base58, base64urlnopad } from "@scure/base";
import { beforeAll, describe, expect, it, vi } from "vitest";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

class Rng {
  private readonly nextFloat: () => number;
  constructor(readonly seed: number) {
    this.nextFloat = mulberry32(seed);
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.nextFloat() * (max - min + 1));
  }
  bool(): boolean {
    return this.nextFloat() < 0.5;
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }
  bytes(len: number): Uint8Array {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) out[i] = this.int(0, 255);
    return out;
  }
  decimalDigits(len: number): string {
    if (len === 1) return String(this.int(0, 9));
    let out = String(this.int(1, 9));
    for (let i = 1; i < len; i += 1) out += String(this.int(0, 9));
    return out;
  }
}

function forAll<T>(
  seed: number,
  trials: number,
  generate: (rng: Rng, trial: number) => T,
  property: (sample: T, trial: number) => void,
): void {
  const rng = new Rng(seed);
  for (let trial = 0; trial < trials; trial += 1) {
    const sample = generate(rng, trial);
    try {
      property(sample, trial);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Property failed (seed=${seed}, trial=${trial}): ${detail}\nSample: ${JSON.stringify(sample)}`,
      );
    }
  }
}

function randomNonceKeyEncoding(rng: Rng): string {
  const word = "nonce";
  let out = "";
  for (const ch of word) {
    if (rng.int(0, 3) === 0) {
      out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function randomNonNegativeDecimal(rng: Rng): string {
  const bucket = rng.int(0, 4);
  if (bucket === 0) return String(rng.pick([0, 1, 42, Number.MAX_SAFE_INTEGER]));
  if (bucket === 1) return String(BigInt(Number.MAX_SAFE_INTEGER) + BigInt(rng.int(1, 100_000)));
  if (bucket === 2) return rng.decimalDigits(19); // 19-digit int64 / unix nanos
  if (bucket === 3) return rng.decimalDigits(rng.int(20, 30)); // well past 2^64
  return rng.decimalDigits(rng.int(2, 18));
}

function randomDecoyText(rng: Rng, decoyNonce: string): string {
  const templates = [
    `tclk1 {"nonce":${decoyNonce},"note":"hello"}`,
    `quoted \\"nonce\\": ${decoyNonce} and {"no\\u006ece":${decoyNonce}}`,
    `plain text with "nonce":${decoyNonce} inside`,
    `escaped backslash \\\\ "nonce":${decoyNonce}`,
  ];
  return rng.pick(templates);
}

describe.each([false, true])("property tests: exact large-nonce JSON parsing (fallback=%s) (#82)", (fallback) => {
  let lib: typeof import("../src/transcript.js");

  beforeAll(async () => {
    vi.resetModules();
    const original = JSON.parse;
    const spy = fallback
      ? vi.spyOn(JSON, "parse").mockImplementation((text, reviver) =>
          original(
            text,
            reviver &&
              function (key, value) {
                return reviver.call(this, key, value);
              },
          ),
        )
      : undefined;
    try {
      lib = await import("../src/transcript.js");
    } finally {
      spy?.mockRestore();
    }
  });

  it("preserves arbitrary-precision decimal nonces losslessly without corrupting JSON-like string payloads", () => {
    forAll(
      0x82_0001,
      150,
      (rng) => {
        const nonce = randomNonNegativeDecimal(rng);
        const decoyNonce = rng.decimalDigits(20);
        const text = randomDecoyText(rng, decoyNonce);
        const keyEnc = randomNonceKeyEncoding(rng);
        const wsBefore = rng.pick(["", " ", "\t", "\n"]);
        const wsAfter = rng.pick(["", " ", "\t", "\r\n"]);
        const otherInt = rng.int(0, 1_000_000);
        return { nonce, text, keyEnc, wsBefore, wsAfter, otherInt };
      },
      ({ nonce, text, keyEnc, wsBefore, wsAfter, otherInt }) => {
        const raw = `{"text":${JSON.stringify(text)},"${keyEnc}"${wsBefore}:${wsAfter}${nonce},"seq":${otherInt}}`;
        const parsed = lib.parseRecordJson(raw) as Record<string, unknown>;
        expect(parsed.nonce).toBe(nonce);
        expect(parsed.text).toBe(text);
        expect(parsed.seq).toBe(otherInt);
      },
    );
  });

  it("verifies signed JSONL transcripts end-to-end for any >2^53 nonce and rejects +-1n tampering", () => {
    forAll(
      0x82_0002,
      60,
      (rng) => {
        const seedHex = Buffer.from(rng.bytes(32)).toString("hex");
        const room = `tclk-room-${rng.int(1, 999)}`;
        const nonce = rng.bool()
          ? String(BigInt(Number.MAX_SAFE_INTEGER) + BigInt(rng.int(1, 999_999)))
          : rng.decimalDigits(rng.int(18, 24));
        const decoyNonce = rng.decimalDigits(19);
        const text = randomDecoyText(rng, decoyNonce);
        const keyEnc = randomNonceKeyEncoding(rng);
        const seq = rng.int(1, 100_000);
        return { seedHex, room, nonce, text, keyEnc, seq };
      },
      ({ seedHex, room, nonce, text, keyEnc, seq }) => {
        const seed = Uint8Array.from(Buffer.from(seedHex, "hex"));
        const pub = ed25519.getPublicKey(seed);
        const did = `did:key:z${base58.encode(Uint8Array.from([0xed, 0x01, ...pub]))}`;
        const sig = base64urlnopad.encode(
          ed25519.sign(new TextEncoder().encode(`${room}|${nonce}|${text}`), seed),
        );

        const row =
          `{"seq":${seq},"ts":"2026-09-04T00:00:00Z","from":${JSON.stringify(did)},` +
          `"${keyEnc}":${nonce},"sig":${JSON.stringify(sig)},"text":${JSON.stringify(text)}}`;

        const [record] = lib.parseTranscriptExport(room, `${row}\n`);
        expect(record).toBeDefined();
        expect(record!.nonce).toBe(nonce);
        expect(record!.line).toBe(text);
        expect(lib.verifyTranscriptRecord(record!).ok).toBe(true);

        // Single-unit perturbation above 2^53 must fail signature verification.
        const plusOne = String(BigInt(nonce) + 1n);
        const minusOne = String(BigInt(nonce) - 1n);
        expect(lib.verifyTranscriptRecord({ ...record!, nonce: plusOne }).ok).toBe(false);
        expect(lib.verifyTranscriptRecord({ ...record!, nonce: minusOne }).ok).toBe(false);
      },
    );
  });

  it("never legalizes non-canonical numeric nonces and never repairs invalid JSON", () => {
    forAll(
      0x82_0003,
      100,
      (rng) => {
        const nonCanonicalKind = rng.int(0, 3);
        let nonCanonical: string;
        if (nonCanonicalKind === 0) {
          nonCanonical = `${rng.int(1, 9)}${rng.bool() ? "e" : "E"}${rng.pick(["", "+"])}${rng.int(1, 20)}`;
        } else if (nonCanonicalKind === 1) {
          nonCanonical = `${rng.int(0, 999)}.${rng.decimalDigits(rng.int(1, 4))}`;
        } else if (nonCanonicalKind === 2) {
          nonCanonical = `-${rng.decimalDigits(rng.int(1, 20))}`;
        } else {
          nonCanonical = "-0";
        }

        const invalidKind = rng.int(0, 2);
        let invalidJson: string;
        if (invalidKind === 0) {
          invalidJson = `{"nonce":0${rng.decimalDigits(rng.int(1, 6))}}`; // leading zero
        } else if (invalidKind === 1) {
          invalidJson = `{"nonce":\u00a0${rng.decimalDigits(10)}}`; // NBSP
        } else {
          invalidJson = `{"nonce":${rng.decimalDigits(10)},}`; // trailing comma
        }

        return { nonCanonical, invalidJson };
      },
      ({ nonCanonical, invalidJson }) => {
        const row =
          `{"seq":1,"ts":"2026-09-04T00:00:00Z","from":"did:key:z6Mk${"f".repeat(44)}",` +
          `"nonce":${nonCanonical},"sig":"${"A".repeat(86)}","text":"hello"}`;
        const parsed = lib.parseRecordJson(row) as Record<string, unknown>;
        expect(parsed.nonce).toBe(nonCanonical);

        const rec = lib.transcriptRecord("tclk-offers", parsed);
        expect(lib.verifyTranscriptRecord(rec)).toEqual({
          ok: false,
          reason: "record nonce is not canonical decimal",
        });

        expect(() => lib.parseRecordJson(invalidJson)).toThrow(SyntaxError);
      },
    );
  });
});
