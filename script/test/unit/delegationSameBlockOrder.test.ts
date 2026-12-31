/**
 * Delegation events must be applied in chain order.
 *
 * The indexer fetches SetDelegate and ClearDelegate logs separately. A wallet
 * that clears its delegation and sets it again in the same block still
 * delegates on chain, so the Set must be read last.
 * The harness is the one used by delegatorCacheIntegrity.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ParquetSchema, ParquetWriter } from "parquetjs";
import { encodePacked, keccak256, pad } from "viem";
import { formatBytes32String } from "ethers/lib/utils";

const state = vi.hoisted(() => ({ root: "", head: 0, logs: vi.fn() }));
vi.mock("path", async (original) => {
  const actual = await original<typeof import("path")>();
  return { ...actual, join: (...parts: string[]) =>
    parts[1] === "../../data" ? state.root : actual.join(...parts) };
});
vi.mock("node:path", async (original) => {
  const actual = await original<typeof import("node:path")>();
  return { ...actual, join: (...parts: string[]) =>
    parts[1] === "../../data" ? state.root : actual.join(...parts) };
});
vi.mock("../../utils/explorerUtils", () => ({
  createBlockchainExplorerUtils: () => ({ getLogsByAddressAndTopics: state.logs }),
}));
vi.mock("../../utils/getClients", () => ({
  getClient: async () => ({
    getBlock: async () => ({ number: BigInt(state.head), timestamp: 200n }),
  }),
}));

const DELEGATE = "0x1111111111111111111111111111111111111111";
const USER = "0x2222222222222222222222222222222222222222";
const SPACE = "sdcrv.eth";
const SET = keccak256(encodePacked(["string"], ["SetDelegate(address,bytes32,address)"]));
const CLEAR = keccak256(encodePacked(["string"], ["ClearDelegate(address,bytes32,address)"]));
const schema = new ParquetSchema({
  event: { type: "UTF8" }, user: { type: "UTF8" }, spaceId: { type: "UTF8" },
  timestamp: { type: "INT64" }, blockNumber: { type: "INT64" },
});
let cache: typeof import("../../utils/cacheUtils");

// Etherscan row shape: hex block number, hex timestamp, hex position in the block.
const log = (topic0: string, block: number, logIndex: number) => ({
  topics: [topic0, pad(USER), formatBytes32String(SPACE), pad(DELEGATE)],
  timeStamp: "0x64", blockNumber: "0x" + block.toString(16), logIndex: "0x" + logIndex.toString(16),
});
const serve = (rows: ReturnType<typeof log>[]) =>
  state.logs.mockImplementation(async (_address, _from, _to, topics) => ({
    result: rows.filter((row) => row.topics[0] === topics["0"]),
  }));

beforeEach(async () => {
  vi.resetModules();
  state.root = mkdtempSync(path.join(tmpdir(), "delegation-order-"));
  const file = path.join(state.root, "delegations", "1", `${DELEGATE}.parquet`);
  mkdirSync(path.dirname(file), { recursive: true });
  state.head = 30_000_002;
  const writer = await ParquetWriter.openFile(schema, file);
  await writer.appendRow({ event: "EndBlock", user: "", spaceId: "", timestamp: 0, blockNumber: 30_000_000 });
  await writer.close();
  state.logs.mockReset();
  vi.setSystemTime(200_000);
  cache = await import("../../utils/cacheUtils");
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(state.root, { recursive: true, force: true });
});

const delegators = async () => {
  await cache.fetchAllDelegators("1", [DELEGATE]);
  return cache.processAllDelegators(SPACE, 100, DELEGATE);
};

describe("delegation events in one block", () => {
  it("control: across two blocks the wallet is kept", async () => {
    serve([log(CLEAR, 30_000_001, 5), log(SET, 30_000_002, 9)]);
    expect(await delegators()).toEqual([USER]);
  });

  it("control: set then clear in one block removes the wallet", async () => {
    serve([log(SET, 30_000_001, 5), log(CLEAR, 30_000_001, 9)]);
    expect(await delegators()).toEqual([]);
  });

  it("clear (position 5) then set (position 9) in one block keeps the wallet", async () => {
    serve([log(CLEAR, 30_000_001, 5), log(SET, 30_000_001, 9)]);
    expect(await delegators()).toEqual([USER]);
  });

  // 0xf and 0x10: compared as text, 16 would come before 15.
  it("compares positions as numbers", async () => {
    serve([log(CLEAR, 30_000_001, 15), log(SET, 30_000_001, 16)]);
    expect(await delegators()).toEqual([USER]);
    serve([log(SET, 30_000_003, 15), log(CLEAR, 30_000_003, 16)]);
    state.head = 30_000_003;
    expect(await delegators()).toEqual([]);
  });

  it("keeps the last of three events in one block", async () => {
    serve([log(SET, 30_000_001, 3), log(CLEAR, 30_000_001, 15), log(SET, 30_000_001, 16)]);
    expect(await delegators()).toEqual([USER]);
  });

  it("reads the explorer's \"0x\" as position 0", async () => {
    const first = { ...log(CLEAR, 30_000_001, 0), logIndex: "0x" };
    serve([first, log(SET, 30_000_001, 1)]);
    expect(await delegators()).toEqual([USER]);
  });

  it("refuses a log without a position in its block", async () => {
    const { logIndex: _dropped, ...bare } = log(SET, 30_000_001, 3);
    serve([bare as ReturnType<typeof log>]);
    await expect(cache.fetchAllDelegators("1", [DELEGATE])).rejects.toThrow(/block position/);
  });

  it("refuses an empty position or a missing block number", async () => {
    serve([{ ...log(SET, 30_000_001, 3), logIndex: "" }]);
    await expect(cache.fetchAllDelegators("1", [DELEGATE])).rejects.toThrow(/block position/);
    serve([{ ...log(SET, 30_000_001, 3), blockNumber: null as unknown as string }]);
    await expect(cache.fetchAllDelegators("1", [DELEGATE])).rejects.toThrow(/block position/);
  });
});
