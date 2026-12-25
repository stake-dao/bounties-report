import { readFileSync } from "node:fs";
import { erc20Abi, getAddress, parseAbi, type PublicClient } from "viem";
import { MerkleData } from "../interfaces/MerkleData";
import { FRAXTAL_SD_FXS, SDFXS_UNIVERSAL_MERKLE, WEEK } from "../utils/constants";
import { findMerkleMatchingRoot } from "../utils/merkle/findPreviousMerkle";
import { computeRoot, toPairMap, loadArtifact } from "../verify/invariants/artifact";
import { checkPreservation, fetchClaimed, unionPairKeys } from "../verify/invariants/preservation";
import { parseJsonRejectingDuplicates } from "../verify/invariants/jsonSafe";
import { Violation } from "../verify/invariants/types";

export interface SdFxsInput {
  period: number;
  proposalId: string;
  snapshotBlock: number;
  delegationBlock: number;
  fraxtalSnapshotBlock: number;
  ethereumFromBlock: number;
  ethereumToBlock: number;
  fraxtalFromBlock: number;
  fraxtalToBlock: number;
  reserveBlock: number;
  baselineRoot: string;
  rewards: { gauge: string; amountWei: string }[];
}

export function readSdFxsInput(file: string): SdFxsInput {
  const { value, duplicates } = parseJsonRejectingDuplicates<SdFxsInput>(readFileSync(file, "utf8"));
  if (duplicates.length) throw new Error("Duplicate sdFXS input keys");
  validateSdFxsInput(value);
  return value;
}

export function validateSdFxsInput(value: SdFxsInput): void {
  for (const key of ["period", "snapshotBlock", "delegationBlock", "fraxtalSnapshotBlock", "ethereumFromBlock", "ethereumToBlock", "fraxtalFromBlock", "fraxtalToBlock", "reserveBlock"] as const) {
    if (!Number.isSafeInteger(value[key]) || value[key] <= 0) throw new Error(`Invalid sdFXS ${key}`);
  }
  if (value.period % WEEK || !/^0x[0-9a-fA-F]{64}$/.test(value.proposalId) ||
      !/^0x[0-9a-fA-F]{64}$/.test(value.baselineRoot) ||
      value.ethereumFromBlock > value.ethereumToBlock || value.fraxtalFromBlock > value.fraxtalToBlock ||
      value.reserveBlock > value.fraxtalToBlock || value.snapshotBlock > value.ethereumToBlock ||
      value.delegationBlock > value.ethereumToBlock || value.fraxtalFromBlock <= value.reserveBlock ||
      value.fraxtalSnapshotBlock > value.fraxtalToBlock) throw new Error("Invalid sdFXS historical input");
  if (!Array.isArray(value.rewards) || !value.rewards.length) throw new Error("Missing exact sdFXS rewards");
  const gauges = new Set<string>();
  for (const reward of value.rewards) {
    const gauge = getAddress(reward.gauge);
    if (gauges.has(gauge) || typeof reward.amountWei !== "string" || !/^[1-9][0-9]*$/.test(reward.amountWei)) {
      throw new Error("Duplicate gauge or invalid integer sdFXS amount");
    }
    gauges.add(gauge);
  }
}

export const SD_FXS_ABI = parseAbi([
  "function root() view returns (bytes32)",
  "function claimed(address,address) view returns (uint256)",
]);
const spec = { target: "voters" as const, chainId: 252, distributor: SDFXS_UNIVERSAL_MERKLE as `0x${string}`, relPath: "sdTkns/sdtkns_merkle_252.json" };

export function readSdFxsTree(file: string): MerkleData {
  const violations: Violation[] = [];
  const artifact = loadArtifact(spec, file, violations);
  if (!artifact || violations.length) throw new Error(`Invalid sdFXS tree: ${violations.map(v => v.detail).join("; ")}`);
  return artifact.raw;
}

export async function resolveSdFxsBaseline(client: PublicClient, input: SdFxsInput, reportsRoot = "bounties-reports") {
  if (await client.getChainId() !== 252) throw new Error("sdFXS requires Fraxtal");
  for (const block of new Set([input.reserveBlock, input.fraxtalToBlock])) {
    const root = await client.readContract({ address: spec.distributor, abi: SD_FXS_ABI, functionName: "root", blockNumber: BigInt(block) });
    if (root.toLowerCase() !== input.baselineRoot.toLowerCase()) throw new Error(`sdFXS baseline root changed at block ${block}`);
  }
  const previous = findMerkleMatchingRoot(input.period, spec.relPath, input.baselineRoot, { reportsRoot });
  if (!previous.foundAt) throw new Error("No recomputed sdFXS baseline matches the active root");
  return { data: readSdFxsTree(previous.foundAt), file: previous.foundAt };
}

/** No expiry or restatement is authorized in the catch-up. Keep the entire reserve. */
export async function checkSdFxsCumulative(client: PublicClient, input: SdFxsInput, previous: MerkleData, proposed: MerkleData) {
  const violations: Violation[] = [];
  const pairs = (tree: MerkleData) => {
    const result = toPairMap(tree, v => { throw new Error(v.detail); });
    if (computeRoot(result).toLowerCase() !== tree.merkleRoot.toLowerCase()) throw new Error("sdFXS root does not recompute");
    for (const tokens of result.values()) for (const token of tokens.keys()) {
      if (token.toLowerCase() !== FRAXTAL_SD_FXS.toLowerCase()) throw new Error(`Unsupported Fraxtal reward token ${token}`);
    }
    return result;
  };
  const baseline = pairs(previous), current = pairs(proposed);
  if (previous.merkleRoot.toLowerCase() !== input.baselineRoot.toLowerCase()) throw new Error("Wrong sdFXS baseline");
  const ctx = { ...spec, pinnedBlock: BigInt(input.fraxtalToBlock) };
  const keys = unionPairKeys(current, baseline);
  const claimed = await fetchClaimed(client, ctx, keys);
  const reservedClaimed = await fetchClaimed(client, { ...ctx, pinnedBlock: BigInt(input.reserveBlock) }, keys);
  checkPreservation(ctx, current, baseline, claimed, violations);
  if (violations.length) throw new Error(violations.map(v => v.detail).join("; "));
  let outstanding = 0n, increase = 0n, paidSinceReserve = 0n, reservedLiability = 0n;
  for (const [account, token] of keys) {
    const before = baseline.get(account)?.get(token) ?? 0n;
    const after = current.get(account)?.get(token);
    if (after === undefined || after < before) throw new Error("sdFXS catch-up cannot remove or reduce an entitlement");
    const paid = claimed.get(`${account}:${token}`)!;
    const reservedPaid = reservedClaimed.get(`${account}:${token}`)!;
    if (paid < reservedPaid || reservedPaid > before || paid > before) throw new Error("sdFXS claims are inconsistent with the active baseline");
    outstanding += after - paid;
    increase += after - before;
    reservedLiability += before - reservedPaid;
    paidSinceReserve += paid - reservedPaid;
  }
  const balanceAt = (block: number) => client.readContract({ address: FRAXTAL_SD_FXS as `0x${string}`, abi: erc20Abi, functionName: "balanceOf", args: [spec.distributor], blockNumber: BigInt(block) });
  const reserve = await balanceAt(input.reserveBlock);
  const balance = await balanceAt(input.fraxtalToBlock);
  if (reserve < reservedLiability) throw new Error("sdFXS baseline is underfunded");
  const required = reserve - paidSinceReserve + increase;
  if (balance < outstanding || balance < required) throw new Error(`Insufficient sdFXS funding: balance=${balance}, required=${required}, outstanding=${outstanding}`);
  return { increase: increase.toString(), outstanding: outstanding.toString(), reserve: reserve.toString(), balance: balance.toString(), required: required.toString() };
}
