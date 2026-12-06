// SPDX-License-Identifier: Apache-2.0
import { ApiPromise, WsProvider } from "@polkadot/api";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { SubmittableExtrinsic } from "@polkadot/api/types";
import type { KeyringPair } from "@polkadot/keyring/types";
import type { Option, Struct } from "@polkadot/types";
import type { ISubmittableResult } from "@polkadot/types/types";
import {
  FlopRail,
  type FlopChain,
  type FlopEscrow,
  type FlopOpenRequest,
  type FlopSnapshot,
  type FlopPendingWriter,
} from "./rail.js";
import { HEX32, resolveFlopConfig, type FlopRailConfig } from "./config.js";

/** No secret fields: safe to retain when a transport failure leaves submission ambiguous. */
export class FlopTransactionError extends Error {
  constructor(
    message: string,
    readonly txHash: string,
  ) {
    super(message);
  }
}
/** Exported for transport tests; never retries a possibly submitted transaction. */
export function finalizedTransaction(
  tx: SubmittableExtrinsic<"promise">,
  signer: KeyringPair,
  timeoutMs: number,
): Promise<ISubmittableResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    const finish = (error?: string, result?: ISubmittableResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe?.();
      if (error) reject(new FlopTransactionError(error, tx.hash.toHex()));
      else resolve(result!);
    };
    const timer = setTimeout(
      () => finish("flop: finality timeout; inspect txHash before retrying"),
      timeoutMs,
    );
    // Reject using our own messages: provider errors may echo the signed preimage calldata.
    try {
      tx.signAndSend(signer, { nonce: -1 }, (result) => {
        try {
          if (
            result.status.isInvalid ||
            result.status.isDropped ||
            result.status.isUsurped ||
            result.status.isFinalityTimeout
          ) {
            finish(
              "flop: transaction rejected or finality unknown; inspect txHash before retrying",
            );
          } else if (result.status.isFinalized) {
            if (
              result.dispatchError ||
              result.events.some(
                ({ event }) =>
                  event.section === "system" &&
                  event.method === "ExtrinsicFailed",
              )
            ) {
              finish("flop: finalized extrinsic failed");
            } else if (
              !result.events.some(
                ({ event }) =>
                  event.section === "system" &&
                  event.method === "ExtrinsicSuccess",
              )
            ) {
              finish("flop: finalized extrinsic has no success event");
            } else finish(undefined, result);
          }
        } catch {
          finish("flop: malformed transaction result");
        }
      }).then(
        (stop) => {
          unsubscribe = stop;
          if (settled) stop();
        },
        () =>
          finish(
            "flop: submission failed or outcome unknown; inspect txHash before retrying",
          ),
      );
    } catch {
      finish(
        "flop: submission failed or outcome unknown; inspect txHash before retrying",
      );
    }
  });
}
function integer(value: unknown, field: string): number {
  const text = String(value);
  if (!/^(0|[1-9][0-9]*)$/.test(text))
    throw new Error(`flop: malformed ${field}`);
  const n = Number(text);
  if (!Number.isSafeInteger(n)) throw new Error(`flop: unsafe ${field}`);
  return n;
}
/** A non-`flop:` error is transport/decoder noise; an existing `flop:` error already names
 * the defect precisely and passes through unchanged rather than being buried under a generic
 * wrapper.
 *
 * The `flop:` prefix check is load-bearing control flow, not decoration, in both directions:
 * connectFlopRail's connection-timeout error carries the prefix specifically so it survives
 * this helper unchanged instead of being re-labelled as a generic connect failure; conversely,
 * if a future `flop:` error's message is reworded to drop the prefix, it silently stops being
 * recognized here and gets buried under this function's generic wrapper message instead of
 * passing through. Any `flop:` error relies on keeping that prefix for this reason. */
function wrapped(error: unknown, message: string): Error {
  if (error instanceof Error && error.message.startsWith("flop:")) return error;
  return new Error(message, { cause: error });
}
const U128_MAX = (1n << 128n) - 1n;
/** Canonical, positive, in-range u128 text. Rejects "0", "-5", "1e3", leading zeros, and
 * anything above the type's range, instead of passing it through as a plausible amount. */
function positiveU128(value: unknown, field: string): string {
  const text = String(value);
  if (!/^[1-9][0-9]*$/.test(text) || BigInt(text) > U128_MAX)
    throw new Error(`flop: malformed ${field}`);
  return text;
}

export class PolkadotFlopChain implements FlopChain {
  readonly account?: string;
  constructor(
    readonly api: ApiPromise,
    private readonly signer?: KeyringPair,
    private readonly timeoutMs = 120_000,
  ) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
      throw new Error("flop: invalid transaction timeout");
    if (signer) {
      if (signer.type !== "ed25519" || signer.publicKey.length !== 32)
        throw new Error("flop: signer must use the party's Ed25519 DID key");
      this.account = `0x${bytesToHex(signer.publicKey)}`;
    }
    if (
      !api.tx.hasStation?.openEscrow ||
      !api.tx.hasStation?.satisfyEscrow ||
      !api.tx.hasStation?.refundEscrow ||
      !api.query.hasStation?.escrows ||
      !api.query.aleph?.lastFinalized
    )
      throw new Error(
        "flop: runtime lacks the required typed escrow/finality API",
      );
  }
  async snapshot(escrowId?: string, at?: string): Promise<FlopSnapshot> {
    let snapshot: FlopSnapshot;
    try {
      snapshot = await this.readSnapshot(escrowId, at);
    } catch (error) {
      throw wrapped(error, "flop: failed to read finalized chain state");
    }
    // Validates the wrapper's own output the same way FlopRail.checkSnapshot does, so a
    // direct FlopChain consumer — which never calls checkSnapshot — cannot be handed a
    // snapshot that claims impossible state (finalized ahead of head, a zero timestamp).
    // Keep this block's predicates in sync with checkSnapshot (flop/src/rail.ts) — the two
    // are intentionally duplicated rather than shared, so a change to one must be mirrored
    // in the other or they will silently drift apart.
    if (
      !HEX32.test(snapshot.genesis) ||
      !HEX32.test(snapshot.hash) ||
      !Number.isSafeInteger(snapshot.number) ||
      snapshot.number < 0 ||
      snapshot.number > 0xffffffff ||
      !Number.isSafeInteger(snapshot.finalizedNumber) ||
      snapshot.finalizedNumber < 0 ||
      snapshot.finalizedNumber > snapshot.number ||
      !Number.isSafeInteger(snapshot.timestampMs) ||
      snapshot.timestampMs <= 0
    )
      throw new Error("flop: malformed finalized snapshot");
    return snapshot;
  }
  private async readSnapshot(
    escrowId?: string,
    at?: string,
  ): Promise<FlopSnapshot> {
    const hash = at ?? (await this.api.rpc.chain.getFinalizedHead()).toHex();
    const [view, header, genesis] = await Promise.all([
      this.api.at(hash),
      this.api.rpc.chain.getHeader(hash),
      this.api.rpc.chain.getBlockHash(0),
    ]);
    const number = integer(header.number.toString(), "height");
    // api.at alone accepts a noncanonical block hash. Explicitly check both canonicality
    // and finalized membership, including when restoring a reference from another process.
    const finalized = await this.api.rpc.chain.getHeader(
      await this.api.rpc.chain.getFinalizedHead(),
    );
    if (
      number > integer(finalized.number.toString(), "finalized height") ||
      (await this.api.rpc.chain.getBlockHash(number)).toHex() !== hash
    )
      throw new Error("flop: snapshot is not canonical finalized state");
    const [timestamp, prefix] = await Promise.all([
      view.query.timestamp.now(),
      view.query.aleph.lastFinalized(),
    ]);
    const prefixJson = prefix.toJSON();
    if (
      prefixJson !== null &&
      (!Array.isArray(prefixJson) || prefixJson.length !== 2)
    )
      throw new Error("flop: malformed runtime finality prefix");
    const snapshot: FlopSnapshot = {
      genesis: genesis.toHex(),
      hash,
      number,
      timestampMs: integer(timestamp.toString(), "timestamp"),
      // Mirrors AlephFinalizedPrefix's documented bootstrap behavior exactly.
      finalizedNumber:
        prefixJson === null
          ? number
          : integer(prefixJson[0], "runtime finalized height"),
    };
    if (escrowId !== undefined) {
      const codec = (await view.query.hasStation.escrows(
        escrowId,
      )) as Option<Struct>;
      if (codec.isSome) {
        snapshot.escrow = this.readEscrow(codec.unwrap());
      }
    }
    return snapshot;
  }
  /** Decodes one escrow record, checking its shape before dereferencing into it so a
   * runtime/metadata mismatch or corrupt RPC response fails closed with a named `flop:`
   * error instead of a raw TypeError. */
  private readEscrow(record: Struct): FlopEscrow {
    const field = (key: string): string => {
      const value = record.get(key);
      if (value === undefined) throw new Error("flop: malformed escrow record");
      return value.toString();
    };
    const account = (value: unknown): string => {
      try {
        return this.api.registry.createType("AccountId32", value).toHex();
      } catch (error) {
        throw new Error("flop: malformed escrow account", { cause: error });
      }
    };
    const raw = record.toJSON();
    if (!raw || typeof raw !== "object")
      throw new Error("flop: malformed escrow record");
    const r = raw as Record<string, unknown>;
    const p = r.policy as
      | { combinator: unknown; clauses: unknown }
      | null
      | undefined;
    if (!p || typeof p !== "object")
      throw new Error("flop: malformed escrow record");
    if (!Array.isArray(p.clauses))
      throw new Error("flop: malformed escrow record");
    // Combinator has a data-bearing Threshold variant: SCALE JSON encodes And
    // as {and:null}, not the plain string used by the fieldless status enum.
    const combinator =
      p.combinator &&
      typeof p.combinator === "object" &&
      Object.keys(p.combinator).length === 1 &&
      (p.combinator as Record<string, unknown>).and === null
        ? "And"
        : JSON.stringify(p.combinator);
    const policy = {
      combinator,
      clauses: p.clauses.map((clause) => {
        if (clause === null || typeof clause !== "object")
          throw new Error("flop: malformed escrow record");
        const keys = Object.keys(clause);
        if (
          keys.length === 1 &&
          keys[0] === "hash" &&
          typeof (clause as Record<string, unknown>).hash === "string"
        )
          return { Hash: (clause as Record<string, unknown>).hash as string };
        return clause; // Any extra/unknown policy leaf fails the exact policy comparison.
      }),
    };
    if (typeof r.id !== "string" || !HEX32.test(r.id))
      throw new Error("flop: malformed escrow record");
    // Deliberately only checks shape (non-empty string), not membership in the known status
    // set: an unrecognized status string is not rejected here as "malformed" — like the policy
    // leaf above, it is left to fail the exact comparison against an expected status downstream
    // instead. "Malformed" and "unexpected" are intentionally not distinguished at this point.
    if (typeof r.status !== "string" || r.status.length === 0)
      throw new Error("flop: malformed escrow record");
    return {
      id: r.id,
      funder: account(r.funder),
      payee: account(r.payee),
      amount: positiveU128(field("amount"), "escrow amount"),
      policy,
      deadline: integer(field("deadline"), "deadline"),
      createdBlock: integer(field("createdBlock"), "created block"),
      status: r.status,
    };
  }
  private async send(
    tx: SubmittableExtrinsic<"promise">,
  ): Promise<ISubmittableResult> {
    if (!this.signer)
      throw new Error(
        "flop: this connection is read-only; provide a local Ed25519 signer",
      );
    return finalizedTransaction(tx, this.signer, this.timeoutMs);
  }
  async open(request: FlopOpenRequest): Promise<string> {
    const result = await this.send(
      this.api.tx.hasStation.openEscrow(
        request.payee,
        request.amount,
        request.policy,
        request.deadlineBlocks,
      ),
    );
    // Read once: a missing txHash must not crash the very error path that reports it.
    const txHash = result.txHash?.toHex?.() ?? "";
    const events = result.events.filter(
      ({ event }) =>
        event.section === "hasStation" && event.method === "EscrowOpened",
    );
    if (events.length !== 1)
      throw new FlopTransactionError(
        "flop: finalized open lacks exactly one EscrowOpened event",
        txHash,
      );
    // Guard before dereferencing: empty/missing event data must fail the same clean,
    // txHash-carrying error as a malformed id, not a raw TypeError with no txHash.
    const data = events[0].event.data as unknown[] | undefined;
    const datum = Array.isArray(data) ? data[0] : undefined;
    const id = datum === undefined || datum === null ? "" : String(datum);
    if (!HEX32.test(id))
      throw new FlopTransactionError("flop: malformed EscrowOpened id", txHash);
    return id;
  }
  async satisfy(id: string, preimages: readonly string[]): Promise<void> {
    await this.send(this.api.tx.hasStation.satisfyEscrow(id, preimages));
  }
  async refund(id: string): Promise<void> {
    await this.send(this.api.tx.hasStation.refundEscrow(id));
  }
}
export interface ConnectFlopRailOptions extends FlopRailConfig {
  signer?: KeyringPair;
  transactionTimeoutMs?: number;
  /** Persist public recovery data before any signed open transaction is sent. */
  persistPending?: FlopPendingWriter;
}
/** Local wallet connection. The caller owns the signer; no secret is sent to the chat/MCP server. */
export async function connectFlopRail(
  options: ConnectFlopRailOptions = {},
): Promise<{
  rail: FlopRail;
  chain: PolkadotFlopChain;
  disconnect(): Promise<void>;
}> {
  const config = resolveFlopConfig(options);
  const provider = new WsProvider(config.rpcUrl, false);
  const api = new ApiPromise({ provider, noInitWarn: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    try {
      await Promise.race([
        (async () => {
          await provider.connect();
          await api.isReadyOrError;
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("flop: connection timed out")),
            20_000,
          );
        }),
      ]);
    } catch (error) {
      // A refused or blackholed endpoint otherwise surfaces as a bare, empty-message
      // ErrorEvent — the caller cannot tell that apart from a DNS failure or a timeout.
      throw wrapped(error, "flop: failed to connect to the FLOP node");
    }
    const genesis = api.genesisHash.toHex();
    if (config.expectedGenesisHash && genesis !== config.expectedGenesisHash)
      throw new Error("flop: genesis mismatch");
    // TOFU on devnet only; thereafter every operation and reference is checked against it.
    const chain = new PolkadotFlopChain(
      api,
      options.signer,
      options.transactionTimeoutMs,
    );
    const rail = new FlopRail(
      chain,
      { ...config, expectedGenesisHash: genesis },
      Date.now,
      options.persistPending,
    );
    await chain.snapshot(); // Check actual finalized storage before returning a usable rail.
    return { rail, chain, disconnect: () => api.disconnect() };
  } catch (error) {
    await api.disconnect();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
