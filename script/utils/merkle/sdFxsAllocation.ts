import { getAddress, parseUnits } from "viem";
import { DELEGATION_ADDRESS, FRAXTAL_SD_FXS } from "../constants";
import { generateMerkleTree } from "../../shared/merkle/generateMerkleTree";
import { SdFxsInput } from "../../sdTkns/sdFxsSafety";

/** Snapshot scores are numbers; reward amounts never pass through floating point. */
function weight(value: number): bigint {
  if (!Number.isFinite(value) || value < 0) throw new Error("Invalid Snapshot weight");
  return parseUnits(value.toFixed(18), 18);
}

export function allocateSdFxs(
  rewards: SdFxsInput["rewards"],
  choices: string[],
  voters: { voter: string; vp: number; choice: Record<string, number> }[],
  delegatorVp: Record<string, number>,
) {
  const amounts: Record<string, bigint> = {};
  const delegation = getAddress(DELEGATION_ADDRESS);
  const add = (account: string, amount: bigint) => {
    const address = getAddress(account);
    amounts[address] = (amounts[address] ?? 0n) + amount;
  };
  const seen = new Set<string>();
  for (const voter of voters) {
    const address = getAddress(voter.voter);
    if (seen.has(address)) throw new Error("Duplicate sdFXS voter");
    seen.add(address);
  }
  let inputTotal = 0n;
  for (const reward of rewards) {
    const gauge = reward.gauge.toLowerCase();
    const matches = choices.flatMap((choice, i) => {
      const match = / - (0x[0-9a-f]+)(?:(?:…|\.\.\.)([0-9a-f]+))?$/i.exec(choice);
      if (!match) return [];
      const [, prefix, suffix] = match;
      return (suffix ? gauge.startsWith(prefix.toLowerCase()) && gauge.endsWith(suffix.toLowerCase()) : gauge === prefix.toLowerCase()) ? [i + 1] : [];
    });
    if (matches.length !== 1) throw new Error(`Unresolved gauge ${reward.gauge}`);
    const index = matches[0];
    const weights = voters.map(v => {
      const total = Object.values(v.choice).reduce((sum, x) => sum + weight(x), 0n);
      return total > 0n ? weight(v.vp) * weight(v.choice[index] ?? 0) / total : 0n;
    });
    const total = weights.reduce((sum, x) => sum + x, 0n);
    if (total === 0n) throw new Error(`No usable voting power for ${reward.gauge}`);
    const pool = BigInt(reward.amountWei);
    inputTotal += pool;
    voters.forEach((v, i) => add(v.voter, pool * weights[i] / total));
  }
  const delegated = amounts[delegation] ?? 0n;
  if (delegated > 0n) {
    const weights = Object.entries(delegatorVp).map(([address, vp]) => [address, weight(vp)] as const);
    const total = weights.reduce((sum, [, vp]) => sum + vp, 0n);
    if (total === 0n) throw new Error("No historical delegator voting power");
    delete amounts[delegation];
    for (const [address, vp] of weights) add(address, delegated * vp / total);
  }
  const distribution = Object.fromEntries(Object.entries(amounts).filter(([, amount]) => amount > 0n)
    .map(([address, amount]) => [address, { [FRAXTAL_SD_FXS]: amount.toString() }]));
  const total = Object.values(amounts).reduce((sum, amount) => sum + amount, 0n);
  return {
    merkleData: generateMerkleTree(distribution),
    statistics: { sdFXS: { total: total.toString(), recipients: Object.keys(distribution).length } },
    delegationRewards: {},
    inputTotal: inputTotal.toString(),
    dust: (inputTotal - total).toString(),
  };
}
