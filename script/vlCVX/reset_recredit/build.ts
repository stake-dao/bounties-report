/**
 * Prepares (never publishes) the Base and Arbitrum voter lists that give back
 * what earlier baseline resets dropped.
 *
 * Rule, per (account, token):
 *   corrected amount = live amount + cumulative amount lost at each reset
 * i.e. the sum of every epoch, never the larger of two. Rewards that the
 * October 2026 recovery moved to the treasury stay there, as in the live list.
 * One wallet (0x181a, CRV) stays below what it already claimed. The weekly
 * generator drops such lines and restarts from `claimed`, so it does not
 * recover that excess from future credits.
 *
 * Usage: pnpm tsx script/vlCVX/reset_recredit/build.ts <8453|42161> <block> <outDir> [--repay-advance]
 *
 * --repay-advance (Base only) also returns the 33 CRV that 0xa008 sent to the
 * distributor on 2025-09-06. Use it only if the CRV top-up covers them.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createPublicClient, erc20Abi, getAddress, http, parseAbi } from "viem";
import { arbitrum, base } from "viem/chains";
import { MerkleData } from "../../interfaces/MerkleData";
import { generateMerkleTree } from "../../shared/merkle/generateMerkleTree";
import { findMerkleMatchingRoot } from "../../utils/merkle/findPreviousMerkle";
import { computeRoot, toPairMap } from "../../verify/invariants/artifact";

const DISTRIBUTOR = "0x000000006feeE0b7a0564Cd5CeB283e10347C4Db";
const CRV = "0x8Ee73c484A26e0A5df2Ee2a4960B789967dd0415";
const EYWA = "0x7A10F506E4c7658e6AD15Fdf0443d450B7FA80D7";
const USDC_ARB = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const W41D7 = getAddress("0x41D7E3dA4678ac1f5B7f607c9f6f2140b87AdC7c".toLowerCase());
const W181A = getAddress("0x181ae03A7F3F320eC1255c913C9cb63fcE12F77A".toLowerCase());
const WA008 = getAddress("0xa0081a1037b577fe97b06fddb4bb309c4e70a89f");
const W148D = getAddress("0x148dc00744E59EaE4AdE9e46d116b15A05fFda0c".toLowerCase());

interface Lost { root: string; file: string; only?: string[] }
const CONFIG: Record<string, { chain: any; rpc: string; lost: Lost[]; corrections: [string, string, bigint, string][] }> = {
  "8453": {
    chain: base,
    rpc: process.env.BASE_RPC ?? "https://base-rpc.publicnode.com",
    // Last list before each reset. The 2025-06-12 reset is absent: the
    // 2025-06-26 list restored it and is carried by the 2025-11-20 list.
    lost: [
      { root: "0xc24a81a7f6", file: "1740614400/vlCVX/merkle_data_non_delegators_8453.json" },
      { root: "0x31f6023d4b", file: "1763596800/vlCVX/vlcvx_merkle_8453.json" },
      { root: "0x7c7ae74da5", file: "1766016000/vlCVX/vlcvx_merkle_8453.json" },
    ],
    corrections: [[W181A, CRV, -507640935237697325461n, "2025-06-12 credit counted twice by the 2025-06-26 repair"]],
  },
  "42161": {
    chain: arbitrum,
    rpc: process.env.ARBITRUM_RPC ?? "https://arbitrum-one-rpc.publicnode.com",
    lost: [
      { root: "0x90a064bb9e", file: "1762387200/vlCVX/vlcvx_merkle_42161.json" },
      // The 2026-09-04 list resumed from this one but dropped two pairs whose
      // pre-reset claims exceeded the post-reset amount.
      { root: "0xb90d3224a5", file: "1766016000/vlCVX/vlcvx_merkle_42161.json", only: [`${W41D7}:${EYWA}`, `${W148D}:${EYWA}`] },
    ],
    corrections: [[W41D7, USDC_ARB, -484017566n, "pre-reset claims already added back by the 2026-09-04 list"]],
  },
};

const abi = parseAbi(["function root() view returns (bytes32)", "function claimed(address,address) view returns (uint256)"]);
const load = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as MerkleData;
const flat = (data: MerkleData) => {
  const out = new Map<string, bigint>();
  for (const [a, tokens] of toPairMap(data, (v) => { throw new Error(v.detail); })) for (const [t, v] of tokens) out.set(`${a}:${t}`, v);
  return out;
};

async function main() {
  const [chainId, block, outDir, flag] = process.argv.slice(2);
  const config = CONFIG[chainId];
  assert(config && /^\d+$/.test(block ?? "") && outDir && (!flag || (chainId === "8453" && flag === "--repay-advance")), "usage: build.ts <8453|42161> <block> <outDir> [--repay-advance]");
  const at = { blockNumber: BigInt(block) };
  const client = createPublicClient({ chain: config.chain, transport: http(config.rpc, { retryCount: 5 }) });

  const root = await client.readContract({ address: DISTRIBUTOR, abi, functionName: "root", ...at });
  const resolved = findMerkleMatchingRoot(Number((await client.getBlock(at)).timestamp), `vlCVX/vlcvx_merkle_${chainId}.json`, root);
  assert(resolved.foundAt, `no archived list matches the live root ${root}`);
  const liveFile = resolved.data;
  const live = flat(liveFile);

  const lost = new Map<string, bigint>();
  for (const source of config.lost) {
    const data = load(path.join("bounties-reports", source.file));
    const amounts = flat(data);
    assert.equal(computeRoot(toPairMap(data)), data.merkleRoot);
    assert(data.merkleRoot.startsWith(source.root), `${source.file} is not the published list`);
    for (const key of source.only ?? amounts.keys()) {
      const amount = amounts.get(key);
      assert(amount !== undefined, `${key} is not in ${source.file}`);
      lost.set(key, (lost.get(key) ?? 0n) + amount);
    }
  }
  const corrections = [...config.corrections];
  if (flag) corrections.push([WA008, CRV, 33n * 10n ** 18n, "advance sent to the distributor on 2025-09-06, tx 0x773acb69, block 35187617"]);
  for (const [a, t, delta] of corrections) {
    const key = `${a}:${t}`;
    assert(lost.has(key), `${key} has nothing to correct`);
    lost.set(key, lost.get(key)! + delta);
  }

  assert([...lost].some(([key, amount]) => (live.get(key) ?? 0n) < amount), "the live list already restores the lost amounts");

  const keys = [...new Set([...live.keys(), ...lost.keys()])].sort();
  const pairs = keys.map((k) => k.split(":") as [`0x${string}`, `0x${string}`]);
  const claimedList = await client.multicall({ ...at, allowFailure: false, contracts: pairs.map((args) => ({ address: DISTRIBUTOR, abi, functionName: "claimed", args }) as const) });
  const tokens = [...new Set(pairs.map(([, t]) => t))].sort();
  const read = (functionName: "symbol" | "decimals") => client.multicall({ ...at, allowFailure: false, contracts: tokens.map((address) => ({ address, abi: erc20Abi, functionName }) as const) });
  const [symbols, decimals] = [await read("symbol"), await read("decimals")];
  const balances = await client.multicall({ ...at, allowFailure: false, contracts: tokens.map((address) => ({ address, abi: erc20Abi, functionName: "balanceOf", args: [DISTRIBUTOR] }) as const) });

  const next = new Map(live);
  const rows: any[] = [];
  const overpaid: any[] = [];
  const totals = Object.fromEntries(tokens.map((t, i) => [t, { symbol: symbols[i], decimals: decimals[i], balance: balances[i] as bigint, claimable: 0n, recredited: 0n }]));
  keys.forEach((key, i) => {
    const [account, token] = pairs[i];
    const claimed = claimedList[i] as bigint, listed = live.get(key) ?? 0n;
    const usable = claimed > listed ? claimed : listed;
    const corrected = listed + (lost.get(key) ?? 0n);
    const recredit = corrected > usable ? corrected - usable : 0n;
    totals[token].claimable += listed > claimed ? listed - claimed : 0n;
    const row = { account, token, symbol: totals[token].symbol, lost: lost.get(key) ?? 0n, listed, claimed, corrected, recredit };
    if (listed && corrected > listed) next.set(key, corrected);
    if (claimed > corrected && lost.has(key)) overpaid.push({ ...row, excess: claimed - corrected });
    if (!recredit) return;
    rows.push(row);
    next.set(key, corrected);
    totals[token].recredited += recredit;
  });

  // Rounding residue of the original weekly lists (under a billionth of a
  // token): taken off the largest recredit instead of requiring a transfer.
  const residue: any[] = [];
  for (const [token, t] of Object.entries(totals)) {
    const missing = t.claimable + t.recredited - t.balance;
    if (missing <= 0n || missing * 10n ** 9n >= 10n ** BigInt(t.decimals as number)) continue;
    const row = rows.filter((r) => r.token === token).reduce((a, b) => (b.recredit > a.recredit ? b : a));
    row.corrected -= missing; row.recredit -= missing; t.recredited -= missing;
    next.set(`${row.account}:${token}`, row.corrected);
    residue.push({ account: row.account, token, wei: missing });
  }

  const distribution: Record<string, Record<string, string>> = {};
  for (const [key, amount] of next) { const [a, t] = key.split(":"); (distribution[a] ??= {})[t] = amount.toString(); }
  const merkle = generateMerkleTree(distribution);
  const rebuilt = flat(merkle);
  for (const [key, amount] of live) assert((rebuilt.get(key) ?? -1n) >= amount, `${key} decreased`);
  const header = await client.getBlock(at);
  const report = {
    status: "PREPARED, NOT PUBLISHED", chainId: Number(chainId), block, blockHash: header.hash, liveRoot: root, correctedRoot: merkle.merkleRoot,
    corrections: corrections.map(([account, token, wei, reason]) => ({ account, token, wei, reason })), residue,
    solvency: Object.values(totals).map((t) => ({ ...t, margin: t.balance - t.claimable - t.recredited })), rows, overpaid,
  };
  const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2) + "\n";
  const suffix = flag ? "_repay-advance" : "";
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `vlcvx_merkle_${chainId}${suffix}.json`), json(merkle));
  fs.writeFileSync(path.join(outDir, `report_${chainId}${suffix}.json`), json(report));
  console.log(chainId + suffix, "live", root, "corrected", merkle.merkleRoot, "wallets", new Set(rows.map((r) => r.account)).size, "pairs", rows.length);
  for (const t of report.solvency) { const f = (x: bigint) => (Number(x) / 10 ** (t.decimals as number)).toFixed(6); console.log(" ", t.symbol, "balance", f(t.balance), "claimable", f(t.claimable), "recredit", f(t.recredited), "margin", f(t.margin), `(${t.margin})`); }
}
main().catch((error) => { console.error(error); process.exit(1); });
