/**
 * Tests for the single-signer Schnorr adaptor signature (UNAUDITED reference).
 *
 * The oracle for correctness is the construction's own verifier plus the cross-module
 * tie-in: the witness extracted from a completed adaptor signature must open the
 * Point(T) leaf (verifyPointWitness) — the PTLC atomic-linkage property.
 */

import { describe, it, expect } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1.js";

import {
  generatePointLock,
  pointLockFromWitness,
  schnorrAdaptor,
  verifyPointWitness,
} from "../src/index.js";
import { SECP256K1_N } from "../src/points.js";

const { getPublicKey, preSign, adapt, extractWitness, verifyPreSignature, verifySignature } =
  schnorrAdaptor;

const SK = "0x" + "11".repeat(32);
const MSG = new TextEncoder().encode("settle inference job #42");

describe("Schnorr adaptor signature", () => {
  it("pre-sign verifies, adapt completes, extract recovers the witness", () => {
    const pk = getPublicKey(SK)!;
    const { witness: t, statement: T } = generatePointLock();

    const pre = preSign(SK, MSG, T)!;
    expect(verifyPreSignature(pk, MSG, T, pre)).toBe(true);

    const sig = adapt(pre, t)!;
    expect(verifySignature(pk, MSG, sig)).toBe(true); // a valid completed signature

    const recovered = extractWitness(pre, sig);
    expect(recovered).toBe(t); // exact witness recovered
  });

  it("THE PTLC bridge: the extracted witness opens the Point(T) leaf", () => {
    const { witness: t, statement: T } = generatePointLock();
    const pre = preSign(SK, MSG, T)!;
    const sig = adapt(pre, t)!;
    const recovered = extractWitness(pre, sig)!;
    // The same scalar that completes the off-chain signature satisfies the on-chain leaf.
    expect(verifyPointWitness(T, recovered)).toBe(true);
  });

  it("a pre-signature alone is not a valid signature (no witness leaked)", () => {
    const pk = getPublicKey(SK)!;
    const { statement: T } = generatePointLock();
    const pre = preSign(SK, MSG, T)!;
    // Treating the pre-signature's announced nonce as a full signature must fail.
    expect(verifySignature(pk, MSG, { nonce: pre.nonce, s: pre.s })).toBe(false);
  });

  it("the wrong witness yields a signature that does not verify", () => {
    const pk = getPublicKey(SK)!;
    const { statement: T } = generatePointLock();
    const wrong = generatePointLock().witness;
    const pre = preSign(SK, MSG, T)!;
    const sig = adapt(pre, wrong)!;
    expect(verifySignature(pk, MSG, sig)).toBe(false);
  });

  it("rejects a pre-signature under a different message or key", () => {
    const pk = getPublicKey(SK)!;
    const { statement: T } = generatePointLock();
    const pre = preSign(SK, MSG, T)!;
    expect(verifyPreSignature(pk, new TextEncoder().encode("other"), T, pre)).toBe(false);
    const otherPk = getPublicKey("0x" + "22".repeat(32))!;
    expect(verifyPreSignature(otherPk, MSG, T, pre)).toBe(false);
  });

  it("hex-string messages and byte messages agree", () => {
    const pk = getPublicKey(SK)!;
    const { witness: t, statement: T } = generatePointLock();
    const msgHex = "0xdeadbeef";
    const pre = preSign(SK, msgHex, T)!;
    const sig = adapt(pre, t)!;
    expect(verifySignature(pk, msgHex, sig)).toBe(true);
  });

  it("fail-closed: malformed input returns null, never throws", () => {
    const { statement: T, witness: t } = generatePointLock();
    // getPublicKey: bad key.
    expect(getPublicKey("0xzz")).toBeNull();
    expect(getPublicKey("0x" + "00".repeat(32))).toBeNull(); // zero scalar
    // preSign: bad statement / bad key.
    expect(preSign(SK, MSG, "0xnot-a-point")).toBeNull();
    expect(preSign("0x00", MSG, T)).toBeNull();
    // adapt: bad witness / bad pre.
    const pre = preSign(SK, MSG, T)!;
    expect(adapt(pre, "0x" + "00".repeat(32))).toBeNull(); // zero witness
    expect(adapt({ nonce: "0xbad", s: pre.s }, t)).toBeNull();
    // extractWitness: malformed scalars and zero witness.
    expect(extractWitness({ nonce: pre.nonce, s: "0xzz" }, { nonce: pre.nonce, s: pre.s })).toBeNull();
    expect(extractWitness(pre, { nonce: pre.nonce, s: pre.s })).toBeNull();
  });
});

describe("scalar range", () => {
  const OVER_ORDER = "0x" + (SECP256K1_N + 1n).toString(16).padStart(64, "0");

  it("adapt refuses a witness the point lock refuses", () => {
    // pointLockFromWitness rejects a scalar >= n, so no statement can ever carry this as
    // its witness. Completing a pre-signature with it must fail rather than quietly adapt
    // under `witness mod n`.
    expect(() => pointLockFromWitness(OVER_ORDER)).toThrow();

    const lock = generatePointLock();
    const pre = preSign(SK, MSG, lock.statement);
    expect(pre).not.toBeNull();
    expect(adapt(pre!, OVER_ORDER)).toBeNull();
  });

  it("a secret key out of range has no public key", () => {
    expect(getPublicKey(OVER_ORDER)).toBeNull();
  });

  it("a pre-signature scalar out of range does not verify", () => {
    const lock = generatePointLock();
    const publicKey = getPublicKey(SK)!;
    const pre = preSign(SK, MSG, lock.statement)!;
    expect(verifyPreSignature(publicKey, MSG, lock.statement, { ...pre, s: OVER_ORDER })).toBe(
      false,
    );
  });
});

describe("canonical scalar and compressed-point encoding", () => {
  const SHORT_SCALAR = "0x01";
  const OVERLONG_SCALAR = "0x" + "00".repeat(33) + "01";

  it("refuses short and overlong scalars wherever points.ts refuses them", () => {
    const lock = generatePointLock();
    const pk = getPublicKey(SK)!;
    const pre = preSign(SK, MSG, lock.statement)!;
    const sig = adapt(pre, lock.witness)!;

    for (const badScalar of [SHORT_SCALAR, OVERLONG_SCALAR]) {
      expect(() => pointLockFromWitness(badScalar)).toThrow();
      expect(getPublicKey(badScalar)).toBeNull();
      expect(preSign(badScalar, MSG, lock.statement)).toBeNull();
      expect(adapt(pre, badScalar)).toBeNull();
      expect(adapt({ nonce: pre.nonce, s: badScalar }, lock.witness)).toBeNull();
      expect(extractWitness({ nonce: pre.nonce, s: badScalar }, sig)).toBeNull();
      expect(extractWitness(pre, { nonce: sig.nonce, s: badScalar })).toBeNull();
      expect(verifyPreSignature(pk, MSG, lock.statement, { nonce: pre.nonce, s: badScalar })).toBe(false);
      expect(verifySignature(pk, MSG, { nonce: sig.nonce, s: badScalar })).toBe(false);
    }
  });

  it("refuses 65-byte uncompressed SEC1 points for statements, public keys, and nonces", () => {
    const toUncompressed = (compressedHex: string): string => {
      const bytes = Uint8Array.from(
        compressedHex.slice(2).match(/.{2}/g)!.map((b) => parseInt(b, 16)),
      );
      const uncompressed = secp256k1.Point.fromBytes(bytes).toBytes(false);
      return "0x" + Array.from(uncompressed, (b) => b.toString(16).padStart(2, "0")).join("");
    };

    const lock = generatePointLock();
    const pk = getPublicKey(SK)!;
    const pre = preSign(SK, MSG, lock.statement)!;
    const sig = adapt(pre, lock.witness)!;

    const uncompressedT = toUncompressed(lock.statement);
    const uncompressedPk = toUncompressed(pk);
    const uncompressedPreNonce = toUncompressed(pre.nonce);
    const uncompressedSigNonce = toUncompressed(sig.nonce);

    expect(uncompressedT.length).toBe(2 + 65 * 2);
    expect(preSign(SK, MSG, uncompressedT)).toBeNull();
    expect(adapt({ nonce: uncompressedPreNonce, s: pre.s }, lock.witness)).toBeNull();
    expect(verifyPreSignature(uncompressedPk, MSG, lock.statement, pre)).toBe(false);
    expect(verifyPreSignature(pk, MSG, uncompressedT, pre)).toBe(false);
    expect(verifyPreSignature(pk, MSG, lock.statement, { nonce: uncompressedPreNonce, s: pre.s })).toBe(false);
    expect(verifySignature(uncompressedPk, MSG, sig)).toBe(false);
    expect(verifySignature(pk, MSG, { nonce: uncompressedSigNonce, s: sig.s })).toBe(false);
  });
});
