// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from "vitest";

const connection = vi.hoisted(() => ({
  connect: vi.fn(() => new Promise<void>(() => {})),
  disconnect: vi.fn(async () => {}),
}));
vi.mock("@polkadot/api", () => ({
  WsProvider: class {
    connect = connection.connect;
  },
  ApiPromise: class {
    isReadyOrError = new Promise<void>(() => {});
    disconnect = connection.disconnect;
  },
}));
import { connectFlopRail } from "../src/chain.js";

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("connection timeout", () => {
  it("rejects and disconnects when the provider never becomes ready", async () => {
    vi.useFakeTimers();
    const result = connectFlopRail().catch((error) => error);
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await result).message).toBe("flop: connection timed out");
    expect(connection.connect).toHaveBeenCalledOnce();
    expect(connection.disconnect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("connection failure wrapping", () => {
  it("wraps a bare provider rejection (a refused or blackholed endpoint) instead of surfacing it raw", async () => {
    // A refused/blackholed endpoint rejects with a bare, often empty-message ErrorEvent,
    // never a flop: error — the caller otherwise cannot tell that apart from a DNS
    // failure, a timeout, or anything else.
    connection.connect.mockImplementationOnce(() =>
      Promise.reject(new Event("error")),
    );
    const error = await connectFlopRail().catch((e) => e);
    expect(error.message).toBe("flop: failed to connect to the FLOP node");
    expect(error.cause).toBeInstanceOf(Event);
    expect(connection.disconnect).toHaveBeenCalledOnce();
  });

  it("still surfaces the timeout's own flop: message unwrapped", async () => {
    vi.useFakeTimers();
    const result = connectFlopRail().catch((error) => error);
    await vi.advanceTimersByTimeAsync(20_000);
    const error = await result;
    expect(error.message).toBe("flop: connection timed out");
    expect(error.cause).toBeUndefined();
  });
});
