// SPDX-License-Identifier: Apache-2.0
//
// Property-based tests for order-independent validation in offerIncludesRail (#131).
// Deterministic seeded PRNG, zero extra dependencies.

import { describe, expect, it } from "vitest";

import {
  CANONICAL_RAIL_IDS,
  matchingRails,
  normalizeRailId,
  normalizeRailIds,
  offerIncludesRail,
  railSetsMatch,
} from "../src/index.js";
import { RAIL_ID_ALIASES } from "../src/frame-fields.generated.js";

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
  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = this.int(0, i);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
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

const VALID_BASE_SPELLINGS: readonly string[] = [
  ...CANONICAL_RAIL_IDS,
  ...Object.keys(RAIL_ID_ALIASES),
];

function randomCaseAndPad(rng: Rng, raw: string): string {
  let out = "";
  for (const ch of raw) {
    out += rng.bool() ? ch.toUpperCase() : ch.toLowerCase();
  }
  const leftPad = " ".repeat(rng.int(0, 2));
  const rightPad = " ".repeat(rng.int(0, 2));
  return `${leftPad}${out}${rightPad}`;
}

function randomValidSpelling(rng: Rng): string {
  return randomCaseAndPad(rng, rng.pick(VALID_BASE_SPELLINGS));
}

function randomInvalidRail(rng: Rng): string {
  const kind = rng.int(0, 3);
  if (kind === 0) {
    // Unregistered but syntactically well-formed rail id.
    const prefixes = ["unknown", "custom", "legacy", "ghost", "unreg"];
    return `${rng.pick(prefixes)}-rail-${rng.int(1, 999)}`;
  }
  if (kind === 1) {
    // Malformed punctuation / separator characters.
    const badChars = [".", "_", " ", "/", "@", ":"];
    return `${rng.pick(CANONICAL_RAIL_IDS)}${rng.pick(badChars)}x`;
  }
  if (kind === 2) {
    // Empty or whitespace-only.
    return " ".repeat(rng.int(0, 3));
  }
  // Leading hyphen or uppercase non-rail token with invalid char.
  return `-${rng.pick(CANONICAL_RAIL_IDS)}!`;
}

describe("property tests: order-independent offerIncludesRail (#131)", () => {
  it("is permutation-invariant and agrees with normalizeRailIds / railSetsMatch on all valid lists", () => {
    forAll(
      0x131_0001,
      200,
      (rng) => {
        const len = rng.int(1, 10);
        const offered = Array.from({ length: len }, () => randomValidSpelling(rng));
        const permuted = rng.shuffle(offered);
        const selected = randomValidSpelling(rng);
        return { offered, permuted, selected };
      },
      ({ offered, permuted, selected }) => {
        const direct = offerIncludesRail(offered, selected);
        const reordered = offerIncludesRail(permuted, selected);
        const oracle = normalizeRailIds(offered).includes(normalizeRailId(selected));

        expect(direct).toBe(oracle);
        expect(reordered).toBe(direct);
        expect(railSetsMatch(offered, [selected])).toBe(direct);
        expect(matchingRails(offered, [selected]).length > 0).toBe(direct);
      },
    );
  });

  it("never short-circuits past an invalid entry regardless of position relative to a matching rail", () => {
    forAll(
      0x131_0002,
      250,
      (rng) => {
        const selected = randomValidSpelling(rng);
        const canonicalSelected = normalizeRailId(selected);
        const matchingSpellings = VALID_BASE_SPELLINGS.filter(
          (s) => normalizeRailId(s) === canonicalSelected,
        );
        const matchEntry = randomCaseAndPad(rng, rng.pick(matchingSpellings));
        const extraValid = Array.from({ length: rng.int(0, 5) }, () => randomValidSpelling(rng));
        const poison = randomInvalidRail(rng);

        // Explicitly construct both match-before-poison (the short-circuit trap) and random order.
        const matchFirst = [matchEntry, ...extraValid, poison];
        const poisonFirst = [poison, matchEntry, ...extraValid];
        const shuffled = rng.shuffle(matchFirst);

        return { selected, matchFirst, poisonFirst, shuffled };
      },
      ({ selected, matchFirst, poisonFirst, shuffled }) => {
        expect(() => offerIncludesRail(matchFirst, selected)).toThrow();
        expect(() => offerIncludesRail(poisonFirst, selected)).toThrow();
        expect(() => offerIncludesRail(shuffled, selected)).toThrow();
      },
    );
  });

  it("fails closed on empty offered lists and on any invalid selected rail", () => {
    forAll(
      0x131_0003,
      100,
      (rng) => {
        const offered = Array.from({ length: rng.int(1, 5) }, () => randomValidSpelling(rng));
        const validSelected = randomValidSpelling(rng);
        const invalidSelected = randomInvalidRail(rng);
        return { offered, validSelected, invalidSelected };
      },
      ({ offered, validSelected, invalidSelected }) => {
        expect(() => offerIncludesRail([], validSelected)).toThrow(/non-empty array/);
        expect(() => offerIncludesRail(offered, invalidSelected)).toThrow();
      },
    );
  });
});
