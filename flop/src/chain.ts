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
    const hash =
      at ?? (await this.api.rpc.chain.getFinalizedHead())?.toHex();
    if (typeof hash !== "string" || !HEX32.test(hash))
      throw new Error("flop: malformed finalized head");
    const [view, header, genesis] = await Promise.all([
      this.api.at(hash),
      this.api.rpc.chain.getHeader(hash),
      this.api.rpc.chain.getBlockHash(0),
    ]);
    // A pruned non-archive RPC answers getHeader with null; report that as a
    // malformed snapshot instead of dereferencing it.
    const number = integer(header?.number?.toString(), "height");
    // api.at alone accepts a noncanonical block hash. Explicitly check both canonicality
    // and finalized membership, including when restoring a reference from another process.
    const finalized = await this.api.rpc.chain.getHeader(
      await this.api.rpc.chain.getFinalizedHead(),
    );
    if (
      number > integer(finalized?.number?.toString(), "finalized height") ||
      (await this.api.rpc.chain.getBlockHash(number))?.toHex() !== hash
    )
      throw new Error("flop: snapshot is not canonical finalized state");
    const timestampQuery = view?.query?.timestamp?.now;
    const prefixQuery = view?.query?.aleph?.lastFinalized;
    if (
      typeof timestampQuery !== "function" ||
      typeof prefixQuery !== "function"
    )
      throw new Error("flop: malformed finalized snapshot");
    const [timestamp, prefix] = await Promise.all([
      timestampQuery(),
      prefixQuery(),
    ]);
    const prefixJson = prefix?.toJSON();
    if (
      prefixJson !== null &&
      (!Array.isArray(prefixJson) || prefixJson.length !== 2)
    )
      throw new Error("flop: malformed runtime finality prefix");
    const genesisHex = genesis?.toHex();
    if (typeof genesisHex !== "string" || !HEX32.test(genesisHex))
      throw new Error("flop: malformed genesis hash");
    const snapshot: FlopSnapshot = {
      genesis: genesisHex,
      hash,
      number,
      timestampMs: integer(timestamp?.toString(), "timestamp"),
      // Mirrors AlephFinalizedPrefix's documented bootstrap behavior exactly.
      finalizedNumber:
        prefixJson === null
          ? number
          : integer(prefixJson[0], "runtime finalized height"),
    };
    if (escrowId !== undefined) {
      const escrowsQuery = view.query?.hasStation?.escrows;
      if (typeof escrowsQuery !== "function")
        throw new Error("flop: malformed escrow record");
      const codec = (await escrowsQuery(escrowId)) as Option<Struct>;
      if (
        !codec ||
        typeof codec.isSome !== "boolean" ||
        typeof codec.unwrap !== "function"
      )
        throw new Error("flop: malformed escrow record");
      if (codec.isSome) {
        const record = codec.unwrap();
        const raw = record?.toJSON() as Record<string, unknown> | null;
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
          throw new Error("flop: malformed escrow record");
        // Re-encode accounts through metadata: JSON may use SS58, while DID mapping is AccountId32.
        const account = (value: unknown) => {
          try {
            return this.api.registry.createType("AccountId32", value).toHex();
          } catch {
            throw new Error("flop: malformed escrow account");
          }
        };
        const p = raw.policy as
          | { combinator: unknown; clauses: Record<string, unknown>[] }
          | undefined;
        if (!p || typeof p !== "object" || !Array.isArray(p.clauses))
          throw new Error("flop: malformed escrow policy");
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
            if (!clause || typeof clause !== "object" || Array.isArray(clause))
              throw new Error("flop: malformed escrow policy");
            const keys = Object.keys(clause);
            if (
              keys.length === 1 &&
              keys[0] === "hash" &&
              typeof clause.hash === "string"
            )
              return { Hash: clause.hash };
            return clause; // Any extra/unknown policy leaf fails the exact policy comparison.
          }),
        };
        const field = (name: string): string => {
          let value: unknown;
          try {
            value = record.get(name);
          } catch {
            throw new Error(`flop: malformed escrow ${name}`);
          }
          if (value == null)
            throw new Error(`flop: malformed escrow ${name}`);
          return value.toString();
        };
        const amount = field("amount");
        if (!/^(0|[1-9][0-9]*)$/.test(amount))
          throw new Error("flop: malformed escrow amount");
        const escrow: FlopEscrow = {
          id: String(raw.id),
          funder: account(raw.funder),
          payee: account(raw.payee),
          amount,
          policy,
          deadline: integer(field("deadline"), "deadline"),
          createdBlock: integer(field("createdBlock"), "created block"),
          status: String(raw.status),
        };
        snapshot.escrow = escrow;
      }
    }
    return snapshot;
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
    const events = result.events.filter(
      ({ event }) =>
        event.section === "hasStation" && event.method === "EscrowOpened",
    );
    if (events.length !== 1)
      throw new FlopTransactionError(
        "flop: finalized open lacks exactly one EscrowOpened event",
        result.txHash.toHex(),
      );
    const id = events[0].event.data[0].toString();
    if (!HEX32.test(id))
      throw new FlopTransactionError(
        "flop: malformed EscrowOpened id",
        result.txHash.toHex(),
      );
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
