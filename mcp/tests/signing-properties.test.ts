// SPDX-License-Identifier: Apache-2.0
//
// Property-based tests for caller-owned seed isolation in signerFromSeed (#245, #246).
// Deterministic seeded PRNG, zero extra dependencies.

import { describe, expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { base64urlnopad } from "@scure/base";

import { canonicalMessage, didFromPublicKey, signerFromSeed } from "../src/signing.js";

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
  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }
  bytes(len: number): Uint8Array {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) out[i] = this.int(0, 255);
    return out;
  }
  ascii(len: number): string {
    const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789-_ ";
    let out = "";
    for (let i = 0; i < len; i += 1) out += alphabet[this.int(0, alphabet.length - 1)]!;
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

type ContainerKind = "u8" | "u8-subarray" | "buffer" | "buffer-subarray";
type MutationKind = "zero" | "ff" | "single-bit" | "xor-mask" | "random-overwrite" | "backing-store";

const CANONICAL_SIG = /^[A-Za-z0-9_-]{85}[AQgw]$/;
const ENCODER = new TextEncoder();

describe("property tests: signerFromSeed seed ownership (#246)", () => {
  it("preserves DID and Ed25519 signatures across caller buffer mutations and aliased views", () => {
    forAll(
      0x246_0001,
      120,
      (rng) => {
        const originalSeed = rng.bytes(32);
        const container = rng.pick<ContainerKind>([
          "u8",
          "u8-subarray",
          "buffer",
          "buffer-subarray",
        ]);
        const offset = container.endsWith("subarray") ? rng.int(0, 64) : 0;
        const tailPad = container.endsWith("subarray") ? rng.int(0, 32) : 0;
        const mutation = rng.pick<MutationKind>([
          "zero",
          "ff",
          "single-bit",
          "xor-mask",
          "random-overwrite",
          "backing-store",
        ]);
        const bitIndex = rng.int(0, 255);
        const mask = rng.bytes(32);
        const replacement = rng.bytes(32);
        const room = `room-${rng.int(1, 999)}`;
        const nonce = String(1_730_000_000_000 + rng.int(0, 999_999));
        const msg1 = canonicalMessage(room, nonce, `tclk1 ${rng.ascii(rng.int(4, 32))}`);
        const msg2 = canonicalMessage(room, `${nonce}1`, `tclk1 ${rng.ascii(rng.int(4, 32))}`);
        return {
          seedHex: Buffer.from(originalSeed).toString("hex"),
          container,
          offset,
          tailPad,
          mutation,
          bitIndex,
          maskHex: Buffer.from(mask).toString("hex"),
          replacementHex: Buffer.from(replacement).toString("hex"),
          msg1,
          msg2,
        };
      },
      ({ seedHex, container, offset, tailPad, mutation, bitIndex, maskHex, replacementHex, msg1, msg2 }) => {
        const originalSeed = Uint8Array.from(Buffer.from(seedHex, "hex"));
        const expectedPub = ed25519.getPublicKey(originalSeed);
        const expectedDid = didFromPublicKey(expectedPub);

        let backing: Uint8Array;
        let view: Uint8Array;
        if (container === "u8") {
          backing = Uint8Array.from(originalSeed);
          view = backing;
        } else if (container === "u8-subarray") {
          backing = new Uint8Array(offset + 32 + tailPad);
          backing.fill(0xa5);
          backing.set(originalSeed, offset);
          view = backing.subarray(offset, offset + 32);
        } else if (container === "buffer") {
          const buf = Buffer.from(originalSeed);
          backing = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          view = buf;
        } else {
          const buf = Buffer.alloc(offset + 32 + tailPad, 0x5a);
          buf.set(originalSeed, offset);
          backing = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          view = buf.subarray(offset, offset + 32);
        }

        const signer = signerFromSeed(view);
        // Construction must not mutate the caller's input bytes.
        expect(Buffer.from(view).toString("hex")).toBe(seedHex);
        expect(signer.did).toBe(expectedDid);

        const sigBefore = signer.sign(msg1);
        expect(sigBefore).toMatch(CANONICAL_SIG);

        // Mutate the caller's view (or its underlying backing store directly).
        if (mutation === "zero") {
          view.fill(0x00);
        } else if (mutation === "ff") {
          view.fill(0xff);
        } else if (mutation === "single-bit") {
          view[bitIndex >> 3] = view[bitIndex >> 3]! ^ (1 << (bitIndex & 7));
        } else if (mutation === "xor-mask") {
          const mask = Buffer.from(maskHex, "hex");
          for (let i = 0; i < 32; i += 1) view[i] = view[i]! ^ mask[i]!;
        } else if (mutation === "random-overwrite") {
          view.set(Buffer.from(replacementHex, "hex"));
        } else {
          backing.fill(0x33, offset, offset + 32);
        }

        const sigAfter = signer.sign(msg1);
        const sigOther = signer.sign(msg2);

        expect(signer.did).toBe(expectedDid);
        expect(sigAfter).toBe(sigBefore);
        expect(sigAfter).toMatch(CANONICAL_SIG);
        expect(sigOther).toMatch(CANONICAL_SIG);

        expect(ed25519.verify(base64urlnopad.decode(sigAfter), ENCODER.encode(msg1), expectedPub)).toBe(true);
        expect(ed25519.verify(base64urlnopad.decode(sigOther), ENCODER.encode(msg2), expectedPub)).toBe(true);

        // Whenever the caller actually changed the seed bytes, the mutated key must NOT verify.
        if (Buffer.from(view).toString("hex") !== seedHex) {
          const mutatedPub = ed25519.getPublicKey(Uint8Array.from(view));
          expect(ed25519.verify(base64urlnopad.decode(sigAfter), ENCODER.encode(msg1), mutatedPub)).toBe(false);
        }
      },
    );
  });

  it("rejects any Uint8Array or Buffer whose length is not 32 bytes", () => {
    forAll(
      0x246_0002,
      80,
      (rng) => {
        let len = rng.int(0, 96);
        if (len === 32) len = 31;
        const asBuffer = rng.int(0, 1) === 1;
        return { len, asBuffer, hex: Buffer.from(rng.bytes(len)).toString("hex") };
      },
      ({ len, asBuffer, hex }) => {
        const raw = Buffer.from(hex, "hex");
        const input = asBuffer ? raw : Uint8Array.from(raw);
        expect(() => signerFromSeed(input)).toThrow(new RegExp(`must be 32 bytes, got ${len}`));
      },
    );
  });
});
