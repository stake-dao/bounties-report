/** Runs the Tuesday generator on its files, with the chain and the price sources replaced. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAddress, getEventSelector, pad, type Hex } from "viem";
import { CRVUSD, DELEGATION_ADDRESS, SCRVUSD, SWAP_EXECUTOR, VOTIUM_FORWARDER } from "../../utils/constants";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const ledger = "script/vlCVX/credits/credits_1799280000.json";
const registry = "script/verify/invariants/restatements.vlcvx.json";
const CRV = "0xd533a949740bb3306d119cc777fa900ba034cd52";
const CVX = "0x4e3fbd56cd56c3e72c1403e103b45db9da5b9d2b";
// The only wallet with a share of the weekly pot. It also has a registered credit.
const A = "0x00E2B38Dc3B6a881A1c56d8536F8e0D3BF3A0DAC";
const voteMarketTx = pad("0x01"), votiumTx = pad("0x02");

const votium = vi.hoisted(() => ({ sold: 0n }));
const deposits = async () => ({ amount: 3n * 10n ** 15n, blockNumber: 1, txHashes: [voteMarketTx, votiumTx],
  transfers: [{ txHash: voteMarketTx, amount: 10n ** 15n }, { txHash: votiumTx, amount: 2n * 10n ** 15n }] });
vi.mock("../../vlCVX/utils", () => ({ getSCRVUsdTransfer: deposits, getDelegatorDeposits: deposits }));
vi.mock("../../utils/chainUtils", () => ({ getClosestBlockTimestamp: async () => 25_999_000 }));
vi.mock("../../utils/getClients", () => ({ getClient: async () => { throw new Error("offline"); } }));
vi.mock("../../utils/priceSanity", async original => ({ ...await original<object>(),
  fetchGeckoTerminalPrices: async () => ({ [CRV]: 1 }) }));
vi.mock("../../vlCVX/3_merkles/forwarderProceedsSplit", async original => ({ ...await original<object>(),
  delegatorPrices: async () => ({ asOf: 0, prices: { [CRV]: 1 }, observations: {} }),
  readProceeds: (_: unknown, { txHash }: { txHash: string }) => txHash === votiumTx
    ? { [CVX]: { sold: votium.sold, shares: 2n * 10n ** 15n } } : { [CRV]: { sold: 7n, shares: 10n ** 15n } } }));
vi.mock("viem", async original => ({ ...await original<object>(), createPublicClient: () => ({
  getBlockNumber: async () => 26_000_000n,
  getTransactionReceipt: async ({ hash }: { hash: Hex }) => ({ logs: hash !== votiumTx ? [] :
    [{ topics: [getEventSelector("Transfer(address,address,uint256)"), pad(VOTIUM_FORWARDER as Hex), pad(SWAP_EXECUTOR as Hex)] }] }),
  // CVX last sold at 0.5 crvUSD per unit, so forty units are worth 20.
  getLogs: async ({ fromBlock }: { fromBlock: bigint }) => fromBlock > 25_904_232n ? [] :
    [{ args: { sellToken: getAddress(CVX), buyToken: CRVUSD, amountIn: 2n, measuredOut: 10n ** 18n } }],
}) }));

let cwd: string;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "delegators-credits-"));
  for (const file of [ledger, registry]) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(cwd, file));
  }
  for (const method of ["log", "warn"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(root);
  fs.rmSync(cwd, { recursive: true, force: true });
});

/** The amounts of the list built on the Tuesday of `period`. The list before it owed A five units. */
async function build(period: number, sold: bigint) {
  const write = (file: string, data: unknown) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), JSON.stringify(data));
  };
  fs.rmSync(path.join(cwd, "bounties-reports"), { recursive: true, force: true });
  const list = `bounties-reports/${period}/vlCVX/merkle_data_delegators.json`;
  write(`bounties-reports/${period - 604800}/vlCVX/merkle_data_delegators.json`,
    { merkleRoot: "", claims: { [A]: { tokens: { [SCRVUSD]: { amount: "5", proof: [] } } } } });
  write(`bounties-reports/${period}/vlCVX/curve/repartition_delegation.json`, { distribution: { totalForwardersShare: "1",
    totalPerGroup: { [CRV]: { forwarders: "7", nonForwarders: "0" } },
    perDelegate: { [DELEGATION_ADDRESS]: { poolTokens: { [CRV]: "7" }, forwarders: { [A]: { [CRV]: "7" } }, nonForwarders: {} } } } });
  write(`bounties-reports/${period}/vlCVX/fxn/repartition_delegation.json`,
    { distribution: { totalForwardersShare: "0", totalPerGroup: {}, perDelegate: {} } });
  write(`weekly-bounties/${period}/votium/claimed_bounties_convex.json`, { curve: { 0: { rewardToken: CVX, amount: "100" } } });
  votium.sold = sold;
  vi.spyOn(Date, "now").mockReturnValue((period + 5 * 86400 + 9 * 3600) * 1000);
  const exit = vi.spyOn(process, "exit").mockClear().mockImplementation((() => {}) as never);
  const errors = vi.spyOn(console, "error").mockClear().mockImplementation(() => {});
  process.chdir(cwd);
  vi.resetModules();
  await import("../../vlCVX/3_merkles/createDelegatorsMerkle");
  // The generator reports its verifier as offline once the list is written, or exits.
  await vi.waitFor(() => expect(errors).toHaveBeenCalled());
  if (exit.mock.calls.length) {
    expect(fs.existsSync(list)).toBe(false);
    throw errors.mock.calls[0][0];
  }
  const { claims } = JSON.parse(fs.readFileSync(list, "utf8"));
  return Object.fromEntries(Object.entries<any>(claims).map(([wallet, { tokens }]) => [wallet, tokens[SCRVUSD].amount]));
}

// Received 3e15, less half of the 2e15 from Votium and the 1e14 buffer. All of it goes to A, on top of its five units.
const share = 1_900_000_000_000_005n;

it("adds the registered credits on top of the pot, in their own period only", async () => {
  const { claims } = JSON.parse(fs.readFileSync(path.join(root, ledger), "utf8"));
  const credits = Object.fromEntries(Object.entries<any>(claims).map(([wallet, { tokens }]) => [wallet, tokens[SCRVUSD].amount]));
  expect(Object.keys(credits)).toHaveLength(401);
  expect(await build(1799280000, 100n)).toEqual({ ...credits, [A]: String(BigInt(credits[A]) + share) });
  expect(await build(1799884800, 100n)).toEqual({ [A]: String(share) });
});

it("builds no list while Votium we sell is left", async () => {
  await expect(build(1799280000, 60n)).rejects.toThrow(`Votium sale incomplete: 40 base units of ${CVX}`);
});
