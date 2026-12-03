// SPDX-License-Identifier: Apache-2.0
//
// Property-based tests for adaptor zero-witness rejection and receipt rail/ref
// consistency invariants (#51). Deterministic seeded PRNG, zero extra dependencies.

import { describe, expect, it } from "vitest";

import {
  CANONICAL_RAIL_IDS,
  applyFrame,
  hashLockFromPreimage,
  makeAccept,
  makeOffer,
  openContract,
  pointLockFromWitness,
  schnorrAdaptor,
  verifyPointWitness,
  type ReceiptFrame,
} from "../src/index.js";
import { SECP256K1_N } from "../src/points.js";

const { getPublicKey, preSign, adapt, extractWitness, verifyPreSignature, verifySignature } =
  schnorrAdaptor;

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
  hex(bytes: number, prefix = "0x"): string {
    let out = prefix;
    for (let i = 0; i < bytes; i += 1) {
      out += this.int(0, 255).toString(16).padStart(2, "0");
    }
    return out;
  }
  scalarBigInt(): bigint {
    // Mix boundary scalars with full 256-bit scalars strictly in [1, SECP256K1_N - 1].
    const edge = this.int(0, 15);
    if (edge === 0) return 1n;
    if (edge === 1) return 2n;
    if (edge === 2) return SECP256K1_N - 1n;
    if (edge === 3) return SECP256K1_N - 2n;
    let v = 0n;
    for (let i = 0; i < 8; i += 1) {
      v = (v << 32n) | BigInt(this.int(0, 0xffff_ffff) >>> 0);
    }
    return (v % (SECP256K1_N - 1n)) + 1n;
  }
  scalarHex(): string {
    return scalarToHex(this.scalarBigInt());
  }
}

function scalarToHex(v: bigint): string {
  const modN = ((v % SECP256K1_N) + SECP256K1_N) % SECP256K1_N;
  return "0x" + modN.toString(16).padStart(64, "0");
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

const PAYER = "did:key:z6Mk" + "f".repeat(44);
const PAYEE = "did:key:z6Mk" + "g".repeat(44);
const PAYMENT_KEY_A = pointLockFromWitness("0x" + "11".repeat(32)).statement;
const PAYMENT_KEY_B = pointLockFromWitness("0x" + "22".repeat(32)).statement;
const BASE_MS = 1_756_700_000_000;
const ZERO_SCALAR_HEX = "0x" + "00".repeat(32);

describe("property tests: adaptor zero-witness & receipt rail/ref invariants (#51)", () => {
  it("extractWitness always returns null when sig.s === pre.s (zero witness)", () => {
    forAll(
      0x51_0001,
      150,
      (rng) => {
        const s = rng.scalarHex();
        const nonce1 = pointLockFromWitness(rng.scalarHex()).statement;
        const nonce2 = rng.bool() ? nonce1 : pointLockFromWitness(rng.scalarHex()).statement;
        return { s, nonce1, nonce2 };
      },
      ({ s, nonce1, nonce2 }) => {
        expect(extractWitness({ nonce: nonce1, s }, { nonce: nonce2, s })).toBeNull();
      },
    );
  });

  it("extractWitness recovers the exact non-zero witness and bridges to verifyPointWitness", () => {
    forAll(
      0x51_0002,
      60,
      (rng) => ({
        sk: rng.scalarHex(),
        witness: rng.scalarHex(),
        msgHex: Buffer.from(rng.bytes(rng.int(0, 64))).toString("hex"),
      }),
      ({ sk, witness, msgHex }) => {
        const pk = getPublicKey(sk)!;
        const msg = Uint8Array.from(Buffer.from(msgHex, "hex"));
        const { statement: T } = pointLockFromWitness(witness);

        const pre = preSign(sk, msg, T)!;
        expect(pre).not.toBeNull();
        expect(verifyPreSignature(pk, msg, T, pre)).toBe(true);

        const sig = adapt(pre, witness)!;
        expect(sig).not.toBeNull();
        expect(verifySignature(pk, msg, sig)).toBe(true);

        const extracted = extractWitness(pre, sig);
        expect(extracted).toBe(witness);
        expect(extracted).not.toBe(ZERO_SCALAR_HEX);
        expect(verifyPointWitness(T, extracted!)).toBe(true);
      },
    );
  });

  it("extractWitness computes non-zero modular difference for any distinct valid scalars", () => {
    const fixedNonce = PAYMENT_KEY_A;
    forAll(
      0x51_0003,
      120,
      (rng) => {
        const s1 = rng.scalarBigInt();
        let s2 = rng.scalarBigInt();
        while (s2 === s1) s2 = rng.scalarBigInt();
        return { s1: scalarToHex(s1), s2: scalarToHex(s2), expected: scalarToHex(s2 - s1) };
      },
      ({ s1, s2, expected }) => {
        const extracted = extractWitness({ nonce: fixedNonce, s: s1 }, { nonce: fixedNonce, s: s2 });
        expect(extracted).toBe(expected);
        expect(extracted).not.toBe(ZERO_SCALAR_HEX);
      },
    );
  });

  it("rejects contradictory receipt rail or ref on claimed and refunded contracts", () => {
    forAll(
      0x51_0004,
      150,
      (rng) => {
        const outcome = rng.bool() ? "claimed" : "refunded";
        const lock = rng.bool() ? "hash" : "point";
        const secret = rng.scalarHex();
        const statement = lock === "hash"
          ? hashLockFromPreimage(secret).hash
          : pointLockFromWitness(secret).statement;
        const lockedRail = rng.pick(CANONICAL_RAIL_IDS);
        const otherRails = CANONICAL_RAIL_IDS.filter((r) => r !== lockedRail);
        const wrongRail = rng.pick(otherRails);
        const lockedRef = `ref-${rng.hex(8, "")}`;
        let wrongRef = `ref-${rng.hex(8, "")}`;
        while (wrongRef === lockedRef) wrongRef = `ref-${rng.hex(8, "")}`;
        const actor = rng.bool() ? PAYER : PAYEE;
        return { outcome, lock, secret, statement, lockedRail, wrongRail, lockedRef, wrongRef, actor, nonceA: rng.hex(8, ""), nonceB: rng.hex(8, "") };
      },
      ({ outcome, lock, secret, statement, lockedRail, wrongRail, lockedRef, wrongRef, actor, nonceA, nonceB }) => {
        const offer = makeOffer({
          from: PAYER,
          role: "payer",
          amount: "1000",
          asset: "FLOP",
          lock,
          rails: [lockedRail, wrongRail],
          claimByMs: BASE_MS + 3_600_000,
          refundAfterMs: BASE_MS + 7_200_000,
          expiresMs: BASE_MS + 600_000,
          paymentKey: lock === "point" ? PAYMENT_KEY_A : undefined,
          nonce: nonceA,
        });
        const accept = makeAccept(offer, {
          from: PAYEE,
          statement,
          paymentKey: lock === "point" ? PAYMENT_KEY_B : undefined,
          nonce: nonceB,
        });

        let state = applyFrame(openContract(offer), accept, BASE_MS).state;
        state = applyFrame(
          state,
          { type: "lock", from: PAYER, contract: accept.contract, rail: lockedRail, ref: lockedRef },
          BASE_MS + 100,
        ).state;

        if (outcome === "claimed") {
          state = applyFrame(
            state,
            { type: "reveal", from: PAYEE, contract: accept.contract, secret, ref: lockedRef },
            BASE_MS + 200,
          ).state;
        } else {
          state = applyFrame(
            state,
            { type: "refund", from: PAYER, contract: accept.contract, ref: lockedRef },
            offer.refundAfterMs,
          ).state;
        }
        expect(state.status).toBe(outcome);

        // Matching receipts (with or without rail/ref) succeed and do not mutate state.
        const validReceipts: ReceiptFrame[] = [
          { type: "receipt", from: actor, contract: accept.contract, outcome },
          { type: "receipt", from: actor, contract: accept.contract, outcome, rail: lockedRail },
          { type: "receipt", from: actor, contract: accept.contract, outcome, ref: lockedRef },
          { type: "receipt", from: actor, contract: accept.contract, outcome, rail: lockedRail, ref: lockedRef },
        ];
        for (const frame of validReceipts) {
          const res = applyFrame(state, frame, offer.refundAfterMs + 10);
          expect(res.ok).toBe(true);
          expect(res.state).toBe(state);
        }

        // Contradictory rail fails closed.
        const badRail = applyFrame(
          state,
          { type: "receipt", from: actor, contract: accept.contract, outcome, rail: wrongRail, ref: lockedRef },
          offer.refundAfterMs + 10,
        );
        expect(badRail.ok).toBe(false);
        expect(badRail.reason).toBe(`receipt rail ${wrongRail} does not match contract rail ${lockedRail}`);

        // Contradictory ref fails closed.
        const badRef = applyFrame(
          state,
          { type: "receipt", from: actor, contract: accept.contract, outcome, rail: lockedRail, ref: wrongRef },
          offer.refundAfterMs + 10,
        );
        expect(badRef.ok).toBe(false);
        expect(badRef.reason).toBe("receipt ref does not match contract railRef");
      },
    );
  });

  it("rejects any receipt on a cancelled contract that names a rail or ref", () => {
    forAll(
      0x51_0005,
      120,
      (rng) => ({
        rail: rng.pick(CANONICAL_RAIL_IDS),
        ref: `ref-${rng.hex(8, "")}`,
        actor: rng.bool() ? PAYER : PAYEE,
        secret: rng.scalarHex(),
        nonceA: rng.hex(8, ""),
        nonceB: rng.hex(8, ""),
      }),
      ({ rail, ref, actor, secret, nonceA, nonceB }) => {
        const offer = makeOffer({
          from: PAYER,
          role: "payer",
          amount: "5000",
          asset: "USDC",
          lock: "hash",
          rails: [rail],
          claimByMs: BASE_MS + 3_600_000,
          refundAfterMs: BASE_MS + 7_200_000,
          expiresMs: BASE_MS + 600_000,
          nonce: nonceA,
        });
        const accept = makeAccept(offer, {
          from: PAYEE,
          statement: hashLockFromPreimage(secret).hash,
          nonce: nonceB,
        });

        const accepted = applyFrame(openContract(offer), accept, BASE_MS).state;
        const cancelled = applyFrame(
          accepted,
          { type: "cancel", from: actor, contract: accept.contract },
          BASE_MS + 100,
        ).state;
        expect(cancelled.status).toBe("cancelled");

        // Clean cancelled receipt without rail/ref succeeds.
        expect(
          applyFrame(
            cancelled,
            { type: "receipt", from: actor, contract: accept.contract, outcome: "cancelled" },
            BASE_MS + 200,
          ).ok,
        ).toBe(true);

        // Naming rail, ref, or both must fail closed.
        const forbidden: ReceiptFrame[] = [
          { type: "receipt", from: actor, contract: accept.contract, outcome: "cancelled", rail },
          { type: "receipt", from: actor, contract: accept.contract, outcome: "cancelled", ref },
          { type: "receipt", from: actor, contract: accept.contract, outcome: "cancelled", rail, ref },
        ];
        for (const frame of forbidden) {
          const res = applyFrame(cancelled, frame, BASE_MS + 200);
          expect(res.ok).toBe(false);
          expect(res.reason).toBe("receipt on cancelled contract cannot name a settlement rail");
        }
      },
    );
  });
});
