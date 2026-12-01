type Choices = Record<string, number>;
type Parts = Array<[number, number]>;
export interface SdCrvAutoVoteCandidate {
  weightedChoices: ReadonlyArray<readonly [number, number]>;
  totalWeight: number; // Includes gauges absent from this proposal.
  voter: string;
  vp: number;
  direct: boolean;
}

function addParts(sum: Choices, parts: Parts) {
  for (const [index, amount] of parts) sum[index] = (sum[index] ?? 0) + amount;
  return sum;
}

function readParts({ weightedChoices, totalWeight, vp }: SdCrvAutoVoteCandidate): Parts {
  if (!Number.isSafeInteger(totalWeight) || totalWeight < 0) throw new Error("Invalid sdCRV weight sum");
  const parts: Parts = [];
  let knownWeight = 0;
  for (const [index, weight] of weightedChoices) {
    if (!Number.isSafeInteger(index) || index < 1 || !Number.isSafeInteger(weight) || weight < 0) {
      throw new Error("Invalid sdCRV registration weight");
    }
    knownWeight += weight;
    if (knownWeight > totalWeight) throw new Error("Invalid sdCRV weight sum");
    if (!weight) continue;
    const amount = weight * vp / totalWeight; // Same operation order as the producer.
    if (!Number.isFinite(amount)) throw new Error("Invalid sdCRV contribution");
    if (amount > 0) parts.push([index, amount]);
  }
  return parts;
}

export function reconcileSdCrvAutoVote(signed: Readonly<Choices>, candidates: readonly SdCrvAutoVoteCandidate[]) {
  if (!signed || typeof signed !== "object" || Array.isArray(signed)) throw new Error("Invalid sdCRV ballot choice");
  const targets = Object.entries(signed);
  if (!targets.some(([, value]) => value > 0) || targets.some(([key, value]) =>
    !Number.isSafeInteger(+key) || +key < 1 || String(+key) !== key || !Number.isFinite(value) || value < 0
  )) throw new Error("Invalid sdCRV ballot choice");

  const seen = new Set<string>();
  const counts: Choices = {};
  const rows: { voter: string; direct: boolean; choice: Choices; vp: number }[] = [];
  for (const candidate of candidates) {
    const voter = candidate.voter.toLowerCase();
    if (!/^0x[\da-f]{40}$/.test(voter) || typeof candidate.direct !== "boolean") throw new Error("Invalid sdCRV voter");
    if (!Number.isFinite(candidate.vp) || candidate.vp < 0) throw new Error("Invalid sdCRV voting power");
    if (seen.has(voter)) throw new Error("Duplicate sdCRV candidate");
    seen.add(voter);

    const parts = readParts(candidate);
    const choice = addParts({}, parts);
    const vp = Object.values(choice).reduce((total, weight) => total + weight, 0);
    if (!Number.isFinite(vp)) throw new Error("Invalid sdCRV recognized voting power");
    // A wallet is either present in full or absent. Never round a positive
    // contribution onto a gauge which was absent (or zero) in the ballot.
    if (!parts.length || parts.some(([key]) => !(signed[key] > 0))) continue;
    for (const [key] of parts) counts[key] = (counts[key] ?? 0) + 1;
    rows.push({ voter, direct: candidate.direct, choice, vp });
  }
  // The producer signs Number VP, not token wei. Allow for multiplication,
  // division and reassociation of the per-gauge sums; never apply this to funds.
  const gauges = targets.filter(([, target]) => target > 0).map(([key, target]) => ({
    key, target, epsilon: (4 + 2 * (counts[key] ?? 0)) * Number.EPSILON * target,
  }));
  const wallets = rows.filter(({ choice }) =>
    gauges.every(({ key, target, epsilon }) => (choice[key] ?? 0) - target <= epsilon)
  ).sort((a, b) => Number(a.direct) - Number(b.direct) || b.vp - a.vp || a.voter.localeCompare(b.voter));

  function plus(sum: Choices, choice: Choices): Choices {
    const next = { ...sum };
    for (const [key, value] of Object.entries(choice)) {
      next[key] = (next[key] ?? 0) + value;
      if (!Number.isFinite(next[key])) throw new Error("Invalid sdCRV aggregate");
    }
    return next;
  }
  const remaining: Choices[] = [];
  remaining[wallets.length] = {};
  for (let i = wallets.length - 1; i >= 0; i--) remaining[i] = plus(remaining[i + 1], wallets[i].choice);

  const paid: string[] = [];
  const recipients = new Set<string>();
  let matched = false;
  let visited = 0;
  function search(i: number, sum: Choices): boolean {
    if (++visited > 200_000) throw new Error("sdCRV ballot reconciliation exceeded search budget; review required");
    // Even including all remaining wallets must be enough. Allow a second
    // rounding bound for this independently grouped upper bound, not for a match.
    if (gauges.some(({ key, target, epsilon }) => {
      const current = sum[key] ?? 0;
      const upper = current + (remaining[i][key] ?? 0);
      return current - target > epsilon || !upper || target - upper > 2 * epsilon;
    })) return false;
    const wallet = wallets[i];
    if ((!wallet || wallet.direct) && gauges.every(({ key, target, epsilon }) =>
      sum[key] > 0 && Math.abs(sum[key] - target) <= epsilon
    )) {
      // We visit each set of non-direct recipients once. Multiple direct-only
      // witnesses of the same payout are harmless; a different paid set is not.
      if (matched) throw new Error("Ambiguous individual sdCRV auto-vote attribution");
      matched = true;
      for (const voter of paid) recipients.add(voter);
      return true;
    }
    if (!wallet) return false;
    if (!wallet.direct) paid.push(wallet.voter);
    const included = search(i + 1, plus(sum, wallet.choice));
    if (!wallet.direct) paid.pop();
    if (wallet.direct && included) return true;
    return search(i + 1, sum) || included;
  }
  search(0, {});
  if (!matched) throw new Error("Cannot reconstruct sdCRV ballot");
  // Keep the registry's original payout order for the downstream legacy maths.
  return rows.filter(row => recipients.has(row.voter)).map(({ voter, choice, vp }) => ({ voter, choice, vp }));
}
