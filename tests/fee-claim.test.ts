import {
  Connection,
  Keypair,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import BN from "bn.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type PositionFees,
  buildFeeClaimOperation,
  simulateFeeClaimOperation,
  submitFeeClaimOperation,
} from "../src/meteora";

type RpcReply = {
  result?: unknown;
  error?: { code: number; message: string };
};

function simulationReply(err: unknown = null): RpcReply {
  return { result: { context: { slot: 1_000 }, value: { err, logs: [] } } };
}

const contextError: RpcReply = {
  error: { code: -32016, message: "Minimum context slot has not been reached" },
};

async function fixture() {
  const owner = Keypair.generate();
  const blockhash = Keypair.generate().publicKey.toBase58();
  const requests: { method: string; params: unknown[] }[] = [];
  const simulate = vi.fn<() => RpcReply>().mockReturnValue(simulationReply());
  const blockHeight = vi.fn(() => 900);
  const connection = new Connection("http://localhost:8899", {
    commitment: "confirmed",
    fetch: async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as {
        id: string;
        method: string;
        params: unknown[];
      };
      requests.push({ method: request.method, params: request.params });
      let reply: RpcReply;
      switch (request.method) {
        case "getLatestBlockhash":
          reply = {
            result: {
              context: { slot: 1_000 },
              value: { blockhash, lastValidBlockHeight: 950 },
            },
          };
          break;
        case "simulateTransaction":
          reply = simulate();
          break;
        case "getBlockHeight":
          reply = { result: blockHeight() };
          break;
        case "sendTransaction":
          reply = {
            error: { code: -32002, message: "Submission stopped by test RPC" },
          };
          break;
        default:
          throw new Error(`Unexpected RPC method: ${request.method}`);
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply }),
      );
    },
  });
  const fees = {
    connection,
    owner: owner.publicKey,
    claimableDobermann: new BN(0),
    claimableSol: new BN(1),
    poolState: {},
    cpAmm: {
      claimPositionFee: async () =>
        new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: owner.publicKey,
            toPubkey: owner.publicKey,
            lamports: 0,
          }),
        ),
    },
  } as unknown as PositionFees;
  const operation = await buildFeeClaimOperation(fees, owner);
  return { operation, requests, simulate, blockHeight };
}

afterEach(() => vi.useRealTimers());

describe("fee claim RPC consistency", () => {
  it("carries the blockhash context to simulation and send with identical bytes", async () => {
    const { operation, requests } = await fixture();
    const bytes = Buffer.from(operation.serialized).toString("base64");

    expect(await simulateFeeClaimOperation(operation)).toEqual({
      err: null,
      logs: [],
    });
    await expect(submitFeeClaimOperation(operation)).rejects.toThrow(
      "Submission stopped by test RPC",
    );

    expect(
      requests.find(({ method }) => method === "getLatestBlockhash")?.params,
    ).toEqual([{ commitment: "confirmed" }]);
    expect(
      requests.find(({ method }) => method === "simulateTransaction")?.params,
    ).toEqual([
      bytes,
      {
        encoding: "base64",
        commitment: "confirmed",
        minContextSlot: 1_000,
        sigVerify: true,
        replaceRecentBlockhash: false,
      },
    ]);
    expect(
      requests.find(({ method }) => method === "sendTransaction")?.params,
    ).toEqual([
      bytes,
      {
        encoding: "base64",
        preflightCommitment: "confirmed",
        minContextSlot: 1_000,
        maxRetries: 3,
      },
    ]);
  });

  it("recovers from blockhash and context lag without rebuilding or broadcasting", async () => {
    vi.useFakeTimers();
    const { operation, requests, simulate } = await fixture();
    simulate
      .mockReturnValueOnce(simulationReply("BlockhashNotFound"))
      .mockReturnValueOnce(contextError);

    const result = simulateFeeClaimOperation(operation);
    await vi.advanceTimersByTimeAsync(999);
    expect(simulate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(await result).toEqual({ err: null, logs: [] });
    expect(simulate).toHaveBeenCalledTimes(3);

    const simulations = requests.filter(
      ({ method }) => method === "simulateTransaction",
    );
    expect(simulations[1]).toEqual(simulations[0]);
    expect(simulations[2]).toEqual(simulations[0]);
    expect(Buffer.from(operation.transaction.serialize())).toEqual(
      Buffer.from(operation.serialized),
    );
    expect(
      requests.filter(({ method }) => method === "getLatestBlockhash"),
    ).toHaveLength(1);
    expect(requests.some(({ method }) => method === "sendTransaction")).toBe(
      false,
    );
  });

  it("returns persistent blockhash failure after three attempts", async () => {
    vi.useFakeTimers();
    const { operation, simulate } = await fixture();
    simulate.mockReturnValue(simulationReply("BlockhashNotFound"));

    const result = simulateFeeClaimOperation(operation);
    await vi.runAllTimersAsync();

    expect(await result).toEqual({ err: "BlockhashNotFound", logs: [] });
    expect(simulate).toHaveBeenCalledTimes(3);
  });

  it("throws persistent context lag after three attempts", async () => {
    vi.useFakeTimers();
    const { operation, simulate } = await fixture();
    simulate.mockReturnValue(contextError);

    await Promise.all([
      expect(simulateFeeClaimOperation(operation)).rejects.toThrow(
        "Minimum context slot has not been reached",
      ),
      vi.runAllTimersAsync(),
    ]);

    expect(simulate).toHaveBeenCalledTimes(3);
  });

  it("stops retrying if the signed blockhash expires during the delay", async () => {
    vi.useFakeTimers();
    const { operation, simulate, blockHeight } = await fixture();
    simulate.mockReturnValue(simulationReply("BlockhashNotFound"));
    blockHeight.mockReturnValue(951);

    await Promise.all([
      expect(simulateFeeClaimOperation(operation)).rejects.toThrow(
        "blockhash expired",
      ),
      vi.runAllTimersAsync(),
    ]);

    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it("allows retry at the last valid block height", async () => {
    vi.useFakeTimers();
    const { operation, simulate, blockHeight } = await fixture();
    simulate.mockReturnValueOnce(simulationReply("BlockhashNotFound"));
    blockHeight.mockReturnValue(950);

    const result = simulateFeeClaimOperation(operation);
    await vi.runAllTimersAsync();

    expect(await result).toEqual({ err: null, logs: [] });
    expect(simulate).toHaveBeenCalledTimes(2);
  });

  it("returns instruction errors immediately", async () => {
    const { operation, simulate } = await fixture();
    const err = { InstructionError: [0, { Custom: 1 }] };
    simulate.mockReturnValue(simulationReply(err));

    expect(await simulateFeeClaimOperation(operation)).toEqual({ err, logs: [] });
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it("does not retry unrelated RPC errors", async () => {
    const { operation, simulate } = await fixture();
    simulate.mockReturnValue({
      error: { code: -32602, message: "Invalid params" },
    });

    await expect(simulateFeeClaimOperation(operation)).rejects.toThrow(
      "Invalid params",
    );
    expect(simulate).toHaveBeenCalledTimes(1);
  });
});
