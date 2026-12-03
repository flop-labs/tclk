// SPDX-License-Identifier: Apache-2.0
//
// Property-based tests for expired rehearsal lock rejection and clock validation
// in MemoryRail.verifyLock and PaperRail.verifyLock (#247, #248).
// Deterministic seeded PRNG, zero extra dependencies.

import { describe, expect, it } from "vitest";

import {
  MemoryNoteStore,
  MemoryRail,
  PaperRail,
  hashLockFromPreimage,
  pointLockFromWitness,
  type LockTerms,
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
  hex(bytes: number): string {
    let out = "0x";
    for (let i = 0; i < bytes; i += 1) {
      out += this.int(0, 255).toString(16).padStart(2, "0");
    }
    return out;
  }
  nonzeroScalarHex(): string {
    const lo = BigInt(this.int(1, 0x7fff_ffff));
    const hi = BigInt(this.int(0, 0x7fff_ffff));
    return "0x" + ((hi << 31n) + lo).toString(16).padStart(64, "0");
  }
}

async function forAllAsync<T>(
  seed: number,
  trials: number,
  generate: (rng: Rng, trial: number) => T,
  property: (sample: T, trial: number) => Promise<void>,
): Promise<void> {
  const rng = new Rng(seed);
  for (let trial = 0; trial < trials; trial += 1) {
    const sample = generate(rng, trial);
    try {
      await property(sample, trial);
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

function randomDeal(rng: Rng): { deal: LockTerms; secret: string; lockTime: number } {
  const lock = rng.bool() ? "hash" : "point";
  const secret = rng.nonzeroScalarHex();
  const statement = lock === "hash"
    ? hashLockFromPreimage(secret).hash
    : pointLockFromWitness(secret).statement;
  const lockTime = 1_700_000_000_000 + rng.int(0, 100_000_000);
  const claimByMs = lockTime + rng.int(10_000, 3_600_000);
  const refundAfterMs = claimByMs + rng.int(2, 3_600_000);

  return {
    deal: {
      contract: rng.hex(32),
      lock,
      statement,
      amount: String(rng.int(1, 10_000_000)),
      asset: rng.pick(["PAPER", "FLOP", "USDC"]),
      payer: PAYER,
      payee: PAYEE,
      claimByMs,
      refundAfterMs,
    },
    secret,
    lockTime,
  };
}

describe("property tests: live-lock expiry and clock bounds (#248)", () => {
  it("enforces the exact [0, refundAfterMs) live window without mutating state on both rails", async () => {
    await forAllAsync(
      0x248_0001,
      120,
      (rng) => {
        const railKind = rng.bool() ? "memory" : "paper";
        const { deal, lockTime } = randomDeal(rng);
        const liveTimes = [
          0,
          lockTime,
          deal.claimByMs,
          rng.int(deal.claimByMs, deal.refundAfterMs - 1),
          deal.refundAfterMs - 1,
        ];
        const expiredTimes = [
          deal.refundAfterMs,
          deal.refundAfterMs + 1,
          deal.refundAfterMs + rng.int(2, 10_000_000),
        ];
        return { railKind, deal, lockTime, liveTimes, expiredTimes };
      },
      async ({ railKind, deal, lockTime, liveTimes, expiredTimes }) => {
        let now = lockTime;
        const memRail = railKind === "memory" ? new MemoryRail("memory", () => now) : null;
        const paperRail = railKind === "paper" ? new PaperRail(new MemoryNoteStore(), () => now) : null;
        const rail = memRail ?? paperRail!;

        const ref = await rail.lock(deal);

        for (const t of liveTimes) {
          now = t;
          expect(await rail.verifyLock(deal, ref)).toBe(true);
        }

        for (const t of expiredTimes) {
          now = t;
          expect(await rail.verifyLock(deal, ref)).toBe(false);
          // Read-only guarantee: verification must never auto-refund or alter status.
          if (memRail) {
            expect(memRail.status(ref)).toBe("locked");
          } else {
            expect((await paperRail!.read(ref))?.status).toBe("locked");
          }
        }

        // Explicit refund remains available after failed verification at/after refundAfterMs.
        now = deal.refundAfterMs;
        await rail.refund(ref);
        expect(await rail.verifyLock(deal, ref)).toBe(false);
        now = lockTime;
        expect(await rail.verifyLock(deal, ref)).toBe(false);
      },
    );
  });

  it("fails closed on every non-finite or negative clock reading while keeping the lock claimable", async () => {
    await forAllAsync(
      0x248_0002,
      120,
      (rng) => {
        const railKind = rng.bool() ? "memory" : "paper";
        const { deal, secret, lockTime } = randomDeal(rng);
        const badClock = rng.pick([
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
          -Number.MAX_VALUE,
          -Number.MIN_VALUE,
          -0.5,
          -1,
          -rng.int(2, 1_000_000_000),
        ]);
        return { railKind, deal, secret, lockTime, badClock };
      },
      async ({ railKind, deal, secret, lockTime, badClock }) => {
        let now = lockTime;
        const rail = railKind === "memory"
          ? new MemoryRail("memory", () => now)
          : new PaperRail(new MemoryNoteStore(), () => now);

        const ref = await rail.lock(deal);

        now = badClock;
        expect(await rail.verifyLock(deal, ref)).toBe(false);

        // Restoring a valid in-window clock confirms the lock is intact and claimable.
        now = deal.refundAfterMs - 1;
        expect(await rail.verifyLock(deal, ref)).toBe(true);
        await rail.claim(ref, secret);
        expect(await rail.verifyLock(deal, ref)).toBe(false);
      },
    );
  });

  it("samples PaperRail's clock strictly after the asynchronous note read completes", async () => {
    await forAllAsync(
      0x248_0003,
      80,
      (rng) => {
        const { deal, lockTime } = randomDeal(rng);
        const startNow = rng.int(lockTime, deal.refundAfterMs - 1);
        const expiredOrInvalid = rng.bool()
          ? deal.refundAfterMs + rng.int(0, 500_000)
          : rng.pick([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]);
        return { deal, lockTime, startNow, expiredOrInvalid };
      },
      async ({ deal, lockTime, startNow, expiredOrInvalid }) => {
        const backing = new MemoryNoteStore();
        let now = lockTime;
        let advanceOnRead = false;
        const rail = new PaperRail(
          {
            get: async (ns, key) => {
              const value = await backing.get(ns, key);
              if (advanceOnRead) now = expiredOrInvalid;
              return value;
            },
            set: (ns, key, value, condition) => backing.set(ns, key, value, condition),
          },
          () => now,
        );

        const ref = await rail.lock(deal);
        now = startNow;
        advanceOnRead = true;

        expect(await rail.verifyLock(deal, ref)).toBe(false);
        advanceOnRead = false;
        expect((await rail.read(ref))?.status).toBe("locked");
      },
    );
  });
});
