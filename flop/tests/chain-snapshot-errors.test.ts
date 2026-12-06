// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from "vitest";
import {
  PolkadotFlopChain,
  FlopTransactionError,
  finalizedTransaction,
} from "../src/chain.js";
import type { SubmittableExtrinsic } from "@polkadot/api/types";
import type { KeyringPair } from "@polkadot/keyring/types";

const h = `0x${"12".repeat(32)}`;
const amount = "340282366920938463463374607431768211455"; // u128 max
const fields: Record<string, string> = {
  amount,
  deadline: "150",
  createdBlock: "100",
};
const validRaw = {
  id: h,
  funder: h,
  payee: h,
  policy: {
    combinator: { and: null },
    clauses: [{ hash: h }],
  },
  status: "Open",
};

/** A view whose escrow record can be overridden per test; everything else is a passing
 * finalized-snapshot fixture, matching the shape `chain.test.ts`'s own fixture uses. */
function makeView(overrides: {
  raw?: unknown;
  getField?: (key: string) => { toString: () => string } | undefined;
  registryThrows?: boolean;
} = {}) {
  const raw = "raw" in overrides ? overrides.raw : validRaw;
  return {
    query: {
      timestamp: {
        now: vi.fn(async () => ({ toString: () => "1790000000000" })),
      },
      aleph: {
        lastFinalized: vi.fn(async () => ({ toJSON: () => [99, h] })),
      },
      hasStation: {
        escrows: vi.fn(async () => ({
          isSome: true,
          unwrap: () => ({
            toJSON: () => raw,
            get:
              overrides.getField ??
              ((key: string) => ({ toString: () => fields[key] })),
          }),
        })),
      },
    },
  };
}

function makeApi(view: ReturnType<typeof makeView>, registryThrows = false) {
  return {
    tx: {
      hasStation: {
        openEscrow: vi.fn(),
        satisfyEscrow: vi.fn(),
        refundEscrow: vi.fn(),
      },
    },
    query: {
      hasStation: { escrows: vi.fn() },
      aleph: { lastFinalized: vi.fn() },
    },
    rpc: {
      chain: {
        getFinalizedHead: vi.fn(async () => ({ toHex: () => h })),
        getHeader: vi.fn(async () => ({ number: { toString: () => "100" } })),
        getBlockHash: vi.fn(async () => ({ toHex: () => h })),
      },
    },
    at: vi.fn(async () => view),
    registry: {
      createType: vi.fn((_type: string, v: unknown) => {
        if (registryThrows) throw new Error("boom");
        return { toHex: () => v };
      }),
    },
  } as any;
}

describe("snapshot(): transport failures fail closed as one named error", () => {
  it.each([
    "getFinalizedHead",
    "getHeader",
    "getBlockHash",
  ] as const)("wraps a rejecting rpc.chain.%s", async (method) => {
    const view = makeView();
    const api = makeApi(view);
    api.rpc.chain[method] = vi.fn(async () => {
      throw new TypeError("raw transport failure");
    });
    const chain = new PolkadotFlopChain(api);
    const error = await chain.snapshot(h).catch((e) => e);
    expect(error.message).toBe("flop: failed to read finalized chain state");
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  it("wraps a rejecting api.at", async () => {
    const api = makeApi(makeView());
    api.at = vi.fn(async () => {
      throw new TypeError("raw transport failure");
    });
    const chain = new PolkadotFlopChain(api);
    const error = await chain.snapshot(h).catch((e) => e);
    expect(error.message).toBe("flop: failed to read finalized chain state");
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  it("wraps a rejecting view.query.timestamp.now", async () => {
    const view = makeView();
    view.query.timestamp.now = vi.fn(async () => {
      throw new TypeError("raw transport failure");
    });
    const chain = new PolkadotFlopChain(makeApi(view));
    const error = await chain.snapshot(h).catch((e) => e);
    expect(error.message).toBe("flop: failed to read finalized chain state");
  });

  it("wraps a rejecting view.query.aleph.lastFinalized", async () => {
    const view = makeView();
    view.query.aleph.lastFinalized = vi.fn(async () => {
      throw new TypeError("raw transport failure");
    });
    const chain = new PolkadotFlopChain(makeApi(view));
    const error = await chain.snapshot(h).catch((e) => e);
    expect(error.message).toBe("flop: failed to read finalized chain state");
  });

  it("wraps a rejecting view.query.hasStation.escrows", async () => {
    const view = makeView();
    view.query.hasStation.escrows = vi.fn(async () => {
      throw new TypeError("raw transport failure");
    });
    const chain = new PolkadotFlopChain(makeApi(view));
    const error = await chain.snapshot(h).catch((e) => e);
    expect(error.message).toBe("flop: failed to read finalized chain state");
  });

  it("still lets its own specific flop: errors through unwrapped", async () => {
    const view = makeView();
    const api = makeApi(view);
    api.rpc.chain.getBlockHash = vi.fn(async (n: number) => ({
      toHex: () => (n === 0 ? h : `0x${"34".repeat(32)}`),
    }));
    const chain = new PolkadotFlopChain(api);
    await expect(chain.snapshot(h)).rejects.toThrow("canonical finalized");
  });

  it("a well-formed snapshot still resolves", async () => {
    const chain = new PolkadotFlopChain(makeApi(makeView()));
    const s = await chain.snapshot(h);
    expect(s.escrow?.amount).toBe(amount);
  });
});

describe("snapshot(): validates its own output the way checkSnapshot does", () => {
  it("rejects a finalizedNumber above the snapshot's own number", async () => {
    const view = makeView();
    view.query.aleph.lastFinalized = vi.fn(async () => ({
      toJSON: () => [9999, h],
    }));
    const chain = new PolkadotFlopChain(makeApi(view));
    await expect(chain.snapshot()).rejects.toThrow(
      "flop: malformed finalized snapshot",
    );
  });

  it("rejects a zero timestamp", async () => {
    const view = makeView();
    view.query.timestamp.now = vi.fn(async () => ({ toString: () => "0" }));
    const chain = new PolkadotFlopChain(makeApi(view));
    await expect(chain.snapshot()).rejects.toThrow(
      "flop: malformed finalized snapshot",
    );
  });
});

describe("snapshot(): malformed escrow record shapes fail closed, not with a raw TypeError", () => {
  it("record.toJSON() returning null", async () => {
    const chain = new PolkadotFlopChain(makeApi(makeView({ raw: null })));
    await expect(chain.snapshot(h)).rejects.toThrow(
      "flop: malformed escrow record",
    );
  });

  it("raw.policy missing", async () => {
    const raw = { ...validRaw, policy: undefined };
    const chain = new PolkadotFlopChain(makeApi(makeView({ raw })));
    await expect(chain.snapshot(h)).rejects.toThrow(
      "flop: malformed escrow record",
    );
  });

  it("raw.policy.clauses is a string, not an array", async () => {
    const raw = { ...validRaw, policy: { combinator: null, clauses: "x" } };
    const chain = new PolkadotFlopChain(makeApi(makeView({ raw })));
    await expect(chain.snapshot(h)).rejects.toThrow(
      "flop: malformed escrow record",
    );
  });

  it("a null clause in an otherwise well-formed clauses array", async () => {
    const raw = {
      ...validRaw,
      policy: { combinator: null, clauses: [null] },
    };
    const chain = new PolkadotFlopChain(makeApi(makeView({ raw })));
    await expect(chain.snapshot(h)).rejects.toThrow(
      "flop: malformed escrow record",
    );
  });

  it("missing amount field", async () => {
    const view = makeView({
      getField: (key) =>
        key === "amount" ? undefined : { toString: () => fields[key] },
    });
    const chain = new PolkadotFlopChain(makeApi(view));
    await expect(chain.snapshot(h)).rejects.toThrow(
      "flop: malformed escrow record",
    );
  });

  it.each(["abc", "-5", "0", "", "1e3"])(
    "non-canonical amount %p is rejected instead of passed through",
    async (bad) => {
      const view = makeView({
        getField: (key) => ({
          toString: () => (key === "amount" ? bad : fields[key]),
        }),
      });
      const chain = new PolkadotFlopChain(makeApi(view));
      await expect(chain.snapshot(h)).rejects.toThrow(
        "flop: malformed escrow amount",
      );
    },
  );

  it("missing id becomes a rejection, not the literal string \"undefined\"", async () => {
    const raw = { ...validRaw, id: undefined };
    const chain = new PolkadotFlopChain(makeApi(makeView({ raw })));
    const error = await chain.snapshot(h).catch((e) => e);
    expect(error.message).toBe("flop: malformed escrow record");
  });

  it("missing status becomes a rejection, not the literal string \"undefined\"", async () => {
    const raw = { ...validRaw, status: undefined };
    const chain = new PolkadotFlopChain(makeApi(makeView({ raw })));
    const error = await chain.snapshot(h).catch((e) => e);
    expect(error.message).toBe("flop: malformed escrow record");
  });

  it("a throwing registry.createType becomes flop: malformed escrow account", async () => {
    const api = makeApi(makeView(), true);
    const chain = new PolkadotFlopChain(api);
    const error = await chain.snapshot(h).catch((e) => e);
    expect(error.message).toBe("flop: malformed escrow account");
    expect(error.cause).toBeInstanceOf(Error);
  });
});

describe("open(): guards event data before dereferencing", () => {
  const h2 = `0x${"34".repeat(32)}`;
  function chainWithResult(result: Record<string, unknown>) {
    const api: any = {
      tx: {
        hasStation: {
          openEscrow: vi.fn(() => ({})),
          satisfyEscrow: vi.fn(),
          refundEscrow: vi.fn(),
        },
      },
      query: {
        hasStation: { escrows: vi.fn() },
        aleph: { lastFinalized: vi.fn() },
      },
      rpc: { chain: {} },
    };
    const chain = new PolkadotFlopChain(api, {
      type: "ed25519",
      publicKey: new Uint8Array(32),
    } as unknown as KeyringPair);
    vi.spyOn(
      chain as unknown as { send: (tx: unknown) => Promise<unknown> },
      "send" as never,
    ).mockResolvedValue(result as never);
    return chain;
  }

  it.each([[], undefined, [null], [undefined]])(
    "event.data %p fails with a clean, txHash-carrying error",
    async (data) => {
      const chain = chainWithResult({
        txHash: { toHex: () => h2 },
        events: [
          { event: { section: "hasStation", method: "EscrowOpened", data } },
        ],
      });
      const error = await chain
        .open({
          payee: h,
          amount: "1",
          policy: { combinator: "And", clauses: [] },
          deadlineBlocks: 10,
        })
        .catch((e) => e);
      expect(error).toBeInstanceOf(FlopTransactionError);
      expect(error.message).toBe("flop: malformed EscrowOpened id");
      expect(error.txHash).toBe(h2);
    },
  );

  it("a missing txHash on the result is tolerated, not a crash", async () => {
    const chain = chainWithResult({
      txHash: undefined,
      events: [],
    });
    const error = await chain
      .open({
        payee: h,
        amount: "1",
        policy: { combinator: "And", clauses: [] },
        deadlineBlocks: 10,
      })
      .catch((e) => e);
    expect(error).toBeInstanceOf(FlopTransactionError);
    expect(error.txHash).toBe("");
  });

  it("a well-formed id still resolves", async () => {
    const chain = chainWithResult({
      txHash: { toHex: () => h2 },
      events: [
        {
          event: {
            section: "hasStation",
            method: "EscrowOpened",
            data: [{ toString: () => h }],
          },
        },
      ],
    });
    await expect(
      chain.open({
        payee: h,
        amount: "1",
        policy: { combinator: "And", clauses: [] },
        deadlineBlocks: 10,
      }),
    ).resolves.toBe(h);
  });
});

describe("finalizedTransaction() is unaffected by the chain.ts changes", () => {
  it("still resolves on finalized success (sanity check against regressions)", async () => {
    const stop = vi.fn();
    const tx = {
      hash: { toHex: () => h },
      signAndSend: vi.fn(async (_s: unknown, _o: unknown, cb: any) => {
        cb({
          status: { isFinalized: true },
          events: [{ event: { section: "system", method: "ExtrinsicSuccess" } }],
        });
        return stop;
      }),
    } as unknown as SubmittableExtrinsic<"promise">;
    const signer = {} as KeyringPair;
    await finalizedTransaction(tx, signer, 100);
    expect(stop).toHaveBeenCalledOnce();
  });
});
