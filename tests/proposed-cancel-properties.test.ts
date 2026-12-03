// SPDX-License-Identifier: Apache-2.0
//
// Property-based tests for proposed-state cancel binding and post-cancel receipt
// provenance (#5, #17, #32, #251). Deterministic seeded PRNG, zero extra dependencies.

import { ed25519 } from "@noble/curves/ed25519.js";
import { base58, base64urlnopad } from "@scure/base";
import { describe, expect, it } from "vitest";

import {
  OFFER_ROOM,
  applyFrame,
  encodeFrame,
  foldTranscript,
  hashLockFromPreimage,
  makeAccept,
  makeOffer,
  openContract,
  pointLockFromWitness,
  type CancelFrame,
  type OfferFrame,
  type ReceiptFrame,
  type TranscriptRecord,
} from "../src/index.js";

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
  hex(bytes: number, prefix = "0x"): string {
    let out = prefix;
    for (let i = 0; i < bytes; i += 1) {
      out += this.int(0, 255).toString(16).padStart(2, "0");
    }
    return out;
  }
  nonzeroScalarHex(): string {
    // Small positive 32-byte scalar strictly within [1, secp256k1.n - 1].
    const lo = BigInt(this.int(1, 0x7fff_ffff));
    const hi = BigInt(this.int(0, 0x7fff_ffff));
    return "0x" + ((hi << 31n) + lo).toString(16).padStart(64, "0");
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

function bytesFromHex(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  return Uint8Array.from(clean.match(/../g)!.map((part) => Number.parseInt(part, 16)));
}

function makeIdentity(seedHex: string) {
  const seed = bytesFromHex(seedHex);
  const publicKey = ed25519.getPublicKey(seed);
  const tagged = Uint8Array.from([0xed, 0x01, ...publicKey]);
  return {
    did: `did:key:z${base58.encode(tagged)}`,
    sign(canonical: string): string {
      return base64urlnopad.encode(ed25519.sign(new TextEncoder().encode(canonical), seed));
    },
  };
}

const MAKER = makeIdentity("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
const TAKER = makeIdentity("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb");
const STRANGER = makeIdentity("c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7");

const BASE_MS = 1_756_700_000_000;
const PAYMENT_KEY_A = pointLockFromWitness("0x" + "11".repeat(32)).statement;
const PAYMENT_KEY_B = pointLockFromWitness("0x" + "22".repeat(32)).statement;

function randomOffer(rng: Rng, from: string): { offer: OfferFrame; nowMs: number; secret: string; statement: string } {
  const role = rng.bool() ? "payer" : "payee";
  const lock = rng.bool() ? "hash" : "point";
  const nowMs = BASE_MS + rng.int(0, 50_000);
  const expiresMs = nowMs + rng.int(10_000, 600_000);
  const claimByMs = expiresMs + rng.int(60_000, 3_600_000);
  const refundAfterMs = claimByMs + rng.int(60_000, 3_600_000);
  const secret = rng.nonzeroScalarHex();
  const statement = lock === "hash"
    ? hashLockFromPreimage(secret).hash
    : pointLockFromWitness(secret).statement;

  const offer = makeOffer({
    from,
    role,
    amount: String(rng.int(1, 10_000_000)),
    asset: rng.pick(["FLOP", "USDC", "PAPER"]),
    lock,
    rails: [rng.pick(["flop-htlc", "paper", "x402"])],
    claimByMs,
    refundAfterMs,
    expiresMs,
    paymentKey: lock === "point" ? PAYMENT_KEY_A : undefined,
    nonce: rng.hex(8, ""),
  });

  return { offer, nowMs, secret, statement };
}

function signedRecord(
  room: string,
  seq: number,
  timestampMs: number,
  signer: ReturnType<typeof makeIdentity>,
  line: string,
): TranscriptRecord {
  const nonce = String(100_000 + seq);
  return {
    room,
    seq,
    timestampMs,
    sender: signer.did,
    nonce,
    signature: signer.sign(`${room}|${nonce}|${line}`),
    line,
  };
}

describe("property tests: proposed-state cancel binding (#32)", () => {
  it("never lets a maker-signed cancel for another offer/id cancel a proposed offer", () => {
    forAll(
      0x32_0001,
      150,
      (rng) => {
        const a = randomOffer(rng, MAKER.did);
        let b = randomOffer(rng, MAKER.did);
        while (b.offer.id === a.offer.id) {
          b = randomOffer(rng, MAKER.did);
        }
        const acceptA = makeAccept(a.offer, {
          from: TAKER.did,
          statement: a.statement,
          paymentKey: a.offer.lock === "point" ? PAYMENT_KEY_B : undefined,
          nonce: rng.hex(8, ""),
        });
        const acceptB = makeAccept(b.offer, {
          from: TAKER.did,
          statement: b.statement,
          paymentKey: b.offer.lock === "point" ? PAYMENT_KEY_B : undefined,
          nonce: rng.hex(8, ""),
        });
        const wrongTarget = rng.pick([
          b.offer.id,
          acceptB.contract,
          "0x" + "00".repeat(32),
          rng.hex(32),
        ]);
        const target = wrongTarget === a.offer.id ? b.offer.id : wrongTarget;
        return { a, acceptA, wrongTarget: target };
      },
      ({ a, acceptA, wrongTarget }) => {
        const opened = openContract(a.offer);
        const foreignCancel: CancelFrame = {
          type: "cancel",
          from: MAKER.did,
          contract: wrongTarget,
        };

        const step = applyFrame(opened, foreignCancel, a.nowMs);
        expect(step.ok).toBe(false);
        expect(step.reason).toBe("cancel names a different contract");
        expect(step.state).toBe(opened);
        expect(step.state.status).toBe("proposed");

        // Subsequent accept on offer A must still succeed cleanly.
        const accepted = applyFrame(step.state, acceptA, a.nowMs);
        expect(accepted.ok).toBe(true);
        expect(accepted.state.status).toBe("accepted");
        expect(accepted.state.contract).toBe(acceptA.contract);
      },
    );
  });

  it("isolates cross-offer cancels when folding signed frames from the shared OFFER_ROOM board", () => {
    forAll(
      0x32_0002,
      60,
      (rng) => {
        const a = randomOffer(rng, MAKER.did);
        let b = randomOffer(rng, MAKER.did);
        while (b.offer.id === a.offer.id) {
          b = randomOffer(rng, MAKER.did);
        }
        const acceptA = makeAccept(a.offer, {
          from: TAKER.did,
          statement: a.statement,
          paymentKey: a.offer.lock === "point" ? PAYMENT_KEY_B : undefined,
          nonce: rng.hex(8, ""),
        });
        const acceptB = makeAccept(b.offer, {
          from: TAKER.did,
          statement: b.statement,
          paymentKey: b.offer.lock === "point" ? PAYMENT_KEY_B : undefined,
          nonce: rng.hex(8, ""),
        });
        return { a, b, acceptA, acceptB };
      },
      ({ a, b, acceptA, acceptB }) => {
        const cancelB: CancelFrame = { type: "cancel", from: MAKER.did, contract: b.offer.id };
        const t = Math.min(a.nowMs, b.nowMs);

        // Shared board carries offer A, maker's cancel for offer B, then accept A.
        const boardForA: TranscriptRecord[] = [
          signedRecord(OFFER_ROOM, 1, t, MAKER, encodeFrame(a.offer)),
          signedRecord(OFFER_ROOM, 2, t + 100, MAKER, encodeFrame(cancelB)),
          signedRecord(OFFER_ROOM, 3, t + 200, TAKER, encodeFrame(acceptA)),
        ];
        const foldA = foldTranscript(boardForA);
        expect(foldA.state?.status).toBe("accepted");
        expect(foldA.state?.contract).toBe(acceptA.contract);
        expect(foldA.steps[1]?.ok).toBe(false);
        expect(foldA.steps[1]?.reason).toBe("cancel names a different contract");

        // The same cancel genuinely cancels offer B and blocks accept B on the board.
        const boardForB: TranscriptRecord[] = [
          signedRecord(OFFER_ROOM, 1, t, MAKER, encodeFrame(b.offer)),
          signedRecord(OFFER_ROOM, 2, t + 100, MAKER, encodeFrame(cancelB)),
          signedRecord(OFFER_ROOM, 3, t + 200, TAKER, encodeFrame(acceptB)),
        ];
        const foldB = foldTranscript(boardForB);
        expect(foldB.state?.status).toBe("cancelled");
        expect(foldB.state?.cancelTarget).toBe(b.offer.id);
        expect(foldB.steps[2]?.ok).toBe(false);
      },
    );
  });

  it("binds proposed-state cancel and post-cancel receipt strictly to offer.id", () => {
    forAll(
      0x32_0003,
      150,
      (rng) => {
        const item = randomOffer(rng, MAKER.did);
        let otherHex = rng.hex(32);
        while (otherHex === item.offer.id) otherHex = rng.hex(32);
        return { ...item, otherHex };
      },
      ({ offer, nowMs, otherHex }) => {
        const opened = openContract(offer);

        // Non-party cancel naming offer.id is still rejected.
        const strangerCancel = applyFrame(
          opened,
          { type: "cancel", from: STRANGER.did, contract: offer.id },
          nowMs,
        );
        expect(strangerCancel.ok).toBe(false);
        expect(strangerCancel.reason).toBe("cancel from a non-party");

        // Maker cancel naming offer.id succeeds and pins cancelTarget.
        const cancelled = applyFrame(
          opened,
          { type: "cancel", from: MAKER.did, contract: offer.id },
          nowMs,
        );
        expect(cancelled.ok).toBe(true);
        expect(cancelled.state.status).toBe("cancelled");
        expect(cancelled.state.cancelTarget).toBe(offer.id);

        // Matching receipt succeeds and does not mutate state.
        const goodReceipt: ReceiptFrame = {
          type: "receipt",
          from: MAKER.did,
          contract: offer.id,
          outcome: "cancelled",
        };
        const ack = applyFrame(cancelled.state, goodReceipt, nowMs);
        expect(ack.ok).toBe(true);
        expect(ack.state).toBe(cancelled.state);

        // Any mismatched contract id in the receipt fails closed.
        const badReceipt: ReceiptFrame = {
          type: "receipt",
          from: MAKER.did,
          contract: otherHex,
          outcome: "cancelled",
        };
        const rej = applyFrame(cancelled.state, badReceipt, nowMs);
        expect(rej.ok).toBe(false);
        expect(rej.reason).toBe("receipt names a different contract");
      },
    );
  });

  it("binds accepted-state cancel/receipt to state.contract and never falls back on malformed states", () => {
    forAll(
      0x32_0004,
      100,
      (rng) => {
        const item = randomOffer(rng, MAKER.did);
        const accept = makeAccept(item.offer, {
          from: TAKER.did,
          statement: item.statement,
          paymentKey: item.offer.lock === "point" ? PAYMENT_KEY_B : undefined,
          nonce: rng.hex(8, ""),
        });
        const actor = rng.bool() ? MAKER.did : TAKER.did;
        let wrongHex = rng.hex(32);
        while (wrongHex === accept.contract || wrongHex === item.offer.id) {
          wrongHex = rng.hex(32);
        }
        return { ...item, accept, actor, wrongHex };
      },
      ({ offer, nowMs, accept, actor, wrongHex }) => {
        const accepted = applyFrame(openContract(offer), accept, nowMs);
        expect(accepted.ok).toBe(true);

        // Accepted state rejects cancel naming offer.id or arbitrary other hex.
        expect(
          applyFrame(accepted.state, { type: "cancel", from: actor, contract: offer.id }, nowMs).ok,
        ).toBe(false);
        expect(
          applyFrame(accepted.state, { type: "cancel", from: actor, contract: wrongHex }, nowMs).ok,
        ).toBe(false);

        // Valid accepted-state cancel pins cancelTarget to state.contract.
        const cancelled = applyFrame(
          accepted.state,
          { type: "cancel", from: actor, contract: accept.contract },
          nowMs,
        );
        expect(cancelled.ok).toBe(true);
        expect(cancelled.state.cancelTarget).toBe(accept.contract);

        // Receipt accepts state.contract, rejects offer.id and wrongHex.
        expect(
          applyFrame(
            cancelled.state,
            { type: "receipt", from: actor, contract: accept.contract, outcome: "cancelled" },
            nowMs,
          ).ok,
        ).toBe(true);
        expect(
          applyFrame(
            cancelled.state,
            { type: "receipt", from: actor, contract: offer.id, outcome: "cancelled" },
            nowMs,
          ).ok,
        ).toBe(false);
        expect(
          applyFrame(
            cancelled.state,
            { type: "receipt", from: actor, contract: wrongHex, outcome: "cancelled" },
            nowMs,
          ).ok,
        ).toBe(false);

        // Malformed post-accept states missing contract/cancelTarget never infer offer.id.
        const missingContract = { ...accepted.state, contract: undefined };
        expect(
          applyFrame(missingContract, { type: "cancel", from: actor, contract: offer.id }, nowMs).ok,
        ).toBe(false);
        const missingCancelTarget = { ...cancelled.state, cancelTarget: undefined };
        expect(
          applyFrame(
            missingCancelTarget,
            { type: "receipt", from: actor, contract: offer.id, outcome: "cancelled" },
            nowMs,
          ).ok,
        ).toBe(false);
      },
    );
  });
});
