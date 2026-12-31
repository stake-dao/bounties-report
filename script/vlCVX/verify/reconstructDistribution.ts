/**
 * Independent reconstruction of the vlCVX Thursday voters merkle.
 *
 * Rebuilds every wallet×token week-delta from the primary distribution
 * sources and requires the published merkle to match to the wei. Run after
 * each distribution as the closing invariant.
 *
 * Checks:
 * 1. Proofs — every leaf folds to the published merkleRoot
 * 2. Monotonicity — cumulative claims never shrink or drop vs the previous merkle;
 *    a dropped leaf is legal only when nothing is left to claim on it:
 *    claimed() >= its previous amount (zero-amount recovered leaves, stale leaves)
 * 3. Conservation — flattened perDelegate attribution equals totalPerGroup
 *    per gauge / group / token (routing: pooled = forwarders behind
 *    VLCVX_POOLED_DELEGATES; everyone else raw)
 * 4. Reconstruction — direct legs + raw-routed delegation legs + raw Votium
 *    legs === merkle week delta, wallet×token, wei-exact, no extras either way.
 *    Raw Votium legs are recomputed with the builder's USD floor: a wallet
 *    under it gets no leaf, its value settles through the Tuesday pot
 * 5. Pooled containment — pooled wallets carry no unexplained delta here
 * 6. Votium legality — every raw Votium payee either forwards to the Stake DAO
 *    forwarder per the registry facts, or voted its own vlCVX this round
 * 7. Claimed cap — raw Votium paid per token <= claimed from Votium
 * 8. Withdrawal — votium_thursday_withdrawal equals the log's totalRewardsPaid
 *    and the recomputed raw Votium totals; it may be absent only when no
 *    wallet reaches the floor
 * 9. Votium floor — judged without the builder's function: a wallet clearly
 *    above the floor is paid its attributed wei, one clearly under it is not
 *
 * Non-claim weeks (no votium_forwarders_log) skip checks 6-8 and reconstruct
 * from gauge legs only.
 *
 * Usage:
 *   pnpm tsx script/vlCVX/verify/reconstructDistribution.ts [--timestamp WEEK]
 *
 * Exits non-zero on any failed check.
 */

import * as fs from "fs";
import * as path from "path";
import { keccak256, encodeAbiParameters, concat, getAddress } from "viem";
import { WEEK, VLCVX_POOLED_DELEGATES } from "../../utils/constants";
import { getClient } from "../../utils/getClients";
import {
  computeVotiumRawPayouts,
  MIN_VOTIUM_RAW_PAYOUT_USD,
  type VotiumRawPayoutsResult,
} from "../../utils/votiumRawPayouts";
import {
  CheckResult,
  REPORTS_DIR,
  bp,
  fileExists,
  printSection,
  readJSON,
  shortAddr,
} from "../../utils/verifyHelpers";

const WEEKLY_BOUNTIES_DIR = path.join(__dirname, "../../../weekly-bounties");
const GAUGES = ["curve", "fxn"] as const;
const POOLED = new Set(VLCVX_POOLED_DELEGATES.map((a) => a.toLowerCase()));

const VOTERS_DISTRIBUTOR = "0x000000006feeE0b7a0564Cd5CeB283e10347C4Db" as const;
const CLAIMED_ABI = [
  {
    name: "claimed",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "account", type: "address" },
      { name: "reward", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

const lc = (s: string) => s.toLowerCase();
const legKey = (w: string, t: string) => `${lc(w)}|${lc(t)}`;

function parseTimestamp(): number {
  const idx = process.argv.indexOf("--timestamp");
  if (idx !== -1) return Number(process.argv[idx + 1]);
  const weeks = fs
    .readdirSync(REPORTS_DIR)
    .filter((d) => /^\d+$/.test(d) && fileExists(path.join(REPORTS_DIR, d, "vlCVX/vlcvx_merkle.json")))
    .map(Number)
    .sort((a, b) => b - a);
  if (weeks.length === 0) throw new Error("no vlCVX voters merkle found under bounties-reports/");
  return weeks[0];
}

/** wallet(lc) -> token(lc) -> cumulative wei */
function indexMerkle(merkle: any): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const [addr, claim] of Object.entries<any>(merkle.claims)) {
    for (const [token, v] of Object.entries<any>(claim.tokens)) {
      out.set(legKey(addr, token), BigInt(typeof v === "string" ? v : v.amount));
    }
  }
  return out;
}

/** Leaves of `prev` missing from `cur`. */
export function droppedLeaves(prev: Map<string, bigint>, cur: Map<string, bigint>): string[] {
  return [...prev.keys()].filter((k) => !cur.has(k));
}

/**
 * Monotonicity vs the previous merkle. A dropped leaf is legal only when its
 * on-chain claimed() is at least its previous amount: nothing is left to claim,
 * and the generator re-bases on claimed() if the pair reappears.
 */
export function checkMonotonicity(
  prev: Map<string, bigint>,
  cur: Map<string, bigint>,
  claimed: Map<string, bigint>
): { shrunk: number; pruned: number; dropped: number } {
  let shrunk = 0;
  let pruned = 0;
  let dropped = 0;
  for (const [k, v] of prev) {
    const c = cur.get(k);
    if (c === undefined) {
      if ((claimed.get(k) ?? 0n) >= v) pruned++;
      else dropped++;
    } else if (c < v) shrunk++;
  }
  return { shrunk, pruned, dropped };
}

async function readClaimed(keys: string[]): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  if (keys.length === 0) return out;
  const client = await getClient(1);
  for (let i = 0; i < keys.length; i += 400) {
    const chunk = keys.slice(i, i + 400);
    const results = await client.multicall({
      contracts: chunk.map((k) => {
        const [w, t] = k.split("|");
        return { address: VOTERS_DISTRIBUTOR, abi: CLAIMED_ABI, functionName: "claimed" as const, args: [getAddress(w), getAddress(t)] };
      }),
      allowFailure: false,
    });
    chunk.forEach((k, j) => out.set(k, results[j] as bigint));
  }
  return out;
}

function findPreviousMerkle(timestamp: number): { data: any; foundAt: number } | null {
  for (let back = 1; back <= 8; back++) {
    const ts = timestamp - back * WEEK;
    const p = bp(ts, "vlCVX/vlcvx_merkle.json");
    if (fileExists(p)) return { data: readJSON(p), foundAt: ts };
  }
  return null;
}

function verifyProofs(merkle: any): CheckResult {
  const hashPair = (a: `0x${string}`, b: `0x${string}`) =>
    keccak256(concat(a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a]));
  let leaves = 0;
  let bad = 0;
  for (const [addr, claim] of Object.entries<any>(merkle.claims)) {
    for (const [token, { amount, proof }] of Object.entries<any>(claim.tokens)) {
      leaves++;
      let node = keccak256(
        keccak256(
          encodeAbiParameters(
            [{ type: "address" }, { type: "address" }, { type: "uint256" }],
            [addr as `0x${string}`, token as `0x${string}`, BigInt(amount)]
          )
        )
      );
      for (const p of proof) node = hashPair(node, p);
      if (node !== merkle.merkleRoot) bad++;
    }
  }
  return {
    label: "proofs",
    ok: bad === 0,
    detail: `${leaves} leaves, ${bad} fail to fold to ${merkle.merkleRoot.slice(0, 10)}…`,
  };
}

/**
 * The check's own copy of the Votium payout floor, deliberately not imported
 * from utils/votiumRawPayouts. vlcvxThursdayVotiumFloor.test.ts fails when the
 * two differ, so a change of the floor is caught at merge, not on a Thursday.
 */
export const VOTIUM_FLOOR_USD = 1;
const VOTIUM_FLOOR_SLACK_USD = 0.01;

/**
 * The floor decision, judged without the builder's function: plain USD sums
 * against the check's own floor. Within the slack either decision passes, so
 * rounding at the boundary cannot block a payout. Outside it, a wallet above
 * the floor must be paid, a wallet under it must not, and a paid wallet gets
 * exactly its attributed wei. Returns one line per wallet that breaks this.
 */
export function checkVotiumFloor(
  tokenAllocations: Record<string, Record<string, { amountWei: string; usd: number }>>,
  payouts: Record<string, Record<string, bigint>>
): string[] {
  const owed = new Map<string, { usd: number; tokens: Map<string, bigint> }>();
  for (const [w, tokens] of Object.entries(tokenAllocations)) {
    const entry = owed.get(lc(w)) ?? { usd: 0, tokens: new Map<string, bigint>() };
    owed.set(lc(w), entry);
    for (const [t, leg] of Object.entries(tokens)) {
      const wei = BigInt(leg.amountWei);
      if (wei === 0n) continue;
      entry.tokens.set(lc(t), (entry.tokens.get(lc(t)) ?? 0n) + wei);
      entry.usd += Math.max(Number(leg.usd), 0);
    }
  }
  const problems: string[] = [];
  for (const [w, { usd, tokens }] of owed) {
    const paid = payouts[w];
    if (!paid) {
      // NaN fails both comparisons, so an unreadable USD value is a problem.
      if (tokens.size > 0 && !(usd < VOTIUM_FLOOR_USD + VOTIUM_FLOOR_SLACK_USD)) {
        problems.push(`${shortAddr(w)} unpaid at ${usd.toFixed(2)} USD`);
      }
      continue;
    }
    if (!(usd >= VOTIUM_FLOOR_USD - VOTIUM_FLOOR_SLACK_USD)) {
      problems.push(`${shortAddr(w)} paid at ${usd.toFixed(2)} USD`);
    }
    const exact = Object.keys(paid).length === tokens.size && [...tokens].every(([t, wei]) => paid[t] === wei);
    if (!exact) problems.push(`${shortAddr(w)} paid amounts differ from its attribution`);
  }
  for (const w of Object.keys(payouts)) {
    if (!owed.has(lc(w))) problems.push(`${shortAddr(w)} paid without an attribution`);
  }
  return problems;
}

async function main() {
  const timestamp = parseTimestamp();
  console.log(`\nvlCVX Thursday reconstruction — week ${timestamp}`);

  const merkle = readJSON(bp(timestamp, "vlCVX/vlcvx_merkle.json"));
  const prev = findPreviousMerkle(timestamp);
  if (!prev) throw new Error("no previous voters merkle found within 8 weeks — cannot compute week delta");

  const sections: boolean[] = [];

  // 1. proofs ------------------------------------------------------------------
  sections.push(printSection("proof integrity", [verifyProofs(merkle)]));

  // 2. monotonicity ------------------------------------------------------------
  const curIdx = indexMerkle(merkle);
  const prevIdx = indexMerkle(prev.data);
  // claimed() only grows, so reading it now cannot hide a leaf dropped with an open balance.
  const claimed = await readClaimed(droppedLeaves(prevIdx, curIdx));
  const { shrunk, pruned, dropped } = checkMonotonicity(prevIdx, curIdx, claimed);
  sections.push(
    printSection("cumulative monotonicity", [
      {
        label: `vs ${prev.foundAt}`,
        ok: shrunk === 0 && dropped === 0,
        detail: `${shrunk} shrunk, ${dropped} dropped with an open balance, ${pruned} pruned (nothing left to claim)`,
      },
    ])
  );

  // 3+4+5. rebuild expected week delta from primary sources --------------------
  const expected = new Map<string, { amt: bigint; sources: string[] }>();
  const addLeg = (w: string, t: string, amt: string, src: string) => {
    const k = legKey(w, t);
    const e = expected.get(k) ?? { amt: 0n, sources: [] };
    e.amt += BigInt(amt);
    e.sources.push(src);
    expected.set(k, e);
  };

  const conservation: CheckResult[] = [];
  const pooledWallets = new Set<string>();
  const registryForwarders = new Set<string>();

  for (const gauge of GAUGES) {
    const directPath = bp(timestamp, `vlCVX/${gauge}/repartition.json`);
    if (fileExists(directPath)) {
      for (const [w, v] of Object.entries<any>(readJSON(directPath).distribution)) {
        for (const [t, amt] of Object.entries<any>(v.tokens)) addLeg(w, t, amt, `${gauge}:direct`);
      }
    }

    const delegPath = bp(timestamp, `vlCVX/${gauge}/repartition_delegation.json`);
    if (!fileExists(delegPath)) continue;
    const dist = readJSON(delegPath).distribution;
    for (const w of Object.keys(dist.forwarders ?? {})) registryForwarders.add(lc(w));

    const pooledSum: Record<string, bigint> = {};
    const rawSum: Record<string, bigint> = {};
    for (const [delegate, section] of Object.entries<any>(dist.perDelegate ?? {})) {
      const isPooled = POOLED.has(lc(delegate));
      for (const [group, wallets] of [
        ["forwarders", section.forwarders],
        ["nonForwarders", section.nonForwarders],
      ] as const) {
        for (const [w, tokens] of Object.entries<any>(wallets ?? {})) {
          for (const [t, amt] of Object.entries<any>(tokens)) {
            if (group === "forwarders" && isPooled) {
              pooledSum[lc(t)] = (pooledSum[lc(t)] ?? 0n) + BigInt(amt);
              pooledWallets.add(lc(w));
            } else {
              rawSum[lc(t)] = (rawSum[lc(t)] ?? 0n) + BigInt(amt);
              addLeg(w, t, amt, `${gauge}:deleg(${shortAddr(delegate)},${group})`);
            }
          }
        }
      }
    }
    for (const [t, groups] of Object.entries<any>(dist.totalPerGroup ?? {})) {
      const fileFwd = BigInt(groups.forwarders ?? "0");
      const fileRaw = BigInt(groups.nonForwarders ?? "0");
      const myFwd = pooledSum[lc(t)] ?? 0n;
      const myRaw = rawSum[lc(t)] ?? 0n;
      conservation.push({
        label: `${gauge} ${shortAddr(t)}`,
        ok: fileFwd === myFwd && fileRaw === myRaw,
        detail:
          fileFwd === myFwd && fileRaw === myRaw
            ? `pooled ${myFwd} / raw ${myRaw}`
            : `pooled file=${fileFwd} rebuilt=${myFwd}, raw file=${fileRaw} rebuilt=${myRaw}`,
      });
    }
  }
  sections.push(printSection("perDelegate ↔ totalPerGroup conservation", conservation));

  // votium raw legs (claim weeks only)
  const logPath = bp(timestamp, "vlCVX/curve/votium_forwarders_log.json");
  const log: any = fileExists(logPath) ? readJSON(logPath) : null;
  // Non-claim weeks still write a stub log ({timestamp, message}) — only a
  // log carrying forwardersData marks a claim week.
  const isClaimWeek = log?.forwardersData != null;
  const claimedPath = path.join(WEEKLY_BOUNTIES_DIR, String(timestamp), "votium/claimed_bounties_convex.json");
  const votiumWallets = new Set<string>();
  // Same rule as the builder, recomputed from the attribution and the claims:
  // a wallet under the USD floor is not paid a raw leaf.
  let votiumPaid: VotiumRawPayoutsResult | null = null;
  // Why the payouts could not be recomputed; reported as a failed check below.
  let votiumError = "";
  const tokenAllocations = isClaimWeek ? log.forwardersData.tokenAllocations ?? {} : {};
  if (isClaimWeek) {
    for (const w of Object.keys(tokenAllocations)) votiumWallets.add(lc(w));
    try {
      if (!fileExists(claimedPath)) throw new Error("votium/claimed_bounties_convex.json is missing");
      votiumPaid = computeVotiumRawPayouts({
        claimedBounties: readJSON(claimedPath),
        minimumPayoutUsd: MIN_VOTIUM_RAW_PAYOUT_USD,
        tokenAllocations,
      });
    } catch (error) {
      votiumError = error instanceof Error ? error.message : String(error);
    }
    for (const [w, tokens] of Object.entries(votiumPaid?.payouts ?? {})) {
      for (const [t, amt] of Object.entries(tokens)) addLeg(w, t, amt.toString(), "votium");
    }
  }

  // 4. reconstruction ----------------------------------------------------------
  const deltas = new Map<string, bigint>();
  for (const [k, v] of curIdx) {
    const d = v - (prevIdx.get(k) ?? 0n);
    if (d !== 0n) deltas.set(k, d);
  }
  const mismatches: string[] = [];
  const union = new Set([...expected.keys(), ...deltas.keys()]);
  for (const k of union) {
    const e = expected.get(k)?.amt ?? 0n;
    const d = deltas.get(k) ?? 0n;
    if (e !== d) {
      mismatches.push(
        `${k} expected=${e} merkle=${d} (${(expected.get(k)?.sources ?? ["no source"]).join(" + ")})`
      );
    }
  }
  sections.push(
    printSection("week-delta reconstruction", [
      {
        label: `direct + raw deleg${isClaimWeek ? " + votium" : ""} vs merkle`,
        ok: mismatches.length === 0,
        detail: `${union.size} wallet×token legs, ${mismatches.length} mismatched`,
      },
    ])
  );
  for (const m of mismatches.slice(0, 20)) console.log(`     ↳ ${m}`);

  // 5. pooled containment ------------------------------------------------------
  let pooledLeaks = 0;
  for (const [k, d] of deltas) {
    const w = k.split("|")[0];
    if (!pooledWallets.has(w)) continue;
    if ((expected.get(k)?.amt ?? 0n) !== d) pooledLeaks++;
  }
  sections.push(
    printSection("pooled containment", [
      {
        label: `${pooledWallets.size} pooled wallets`,
        ok: pooledLeaks === 0,
        detail: `${pooledLeaks} unexplained deltas in the Thursday merkle`,
      },
    ])
  );

  // 6-8. votium checks (claim weeks) -------------------------------------------
  if (isClaimWeek) {
    const votedPath = path.join(WEEKLY_BOUNTIES_DIR, String(timestamp), "votium/forwarders_voted_rewards.json");
    const voted = fileExists(votedPath) ? readJSON(votedPath) : null;
    const ownVoters = new Set<string>();
    if (voted) {
      for (const side of ["curveVotes", "fxnVotes"]) {
        for (const w of Object.keys(voted[side] ?? {})) ownVoters.add(lc(w));
      }
    }
    const illegal = [...votiumWallets].filter((w) => !registryForwarders.has(w) && !ownVoters.has(w));
    sections.push(
      printSection("votium payee legality", [
        {
          label: `${votiumWallets.size} raw Votium payees`,
          ok: illegal.length === 0,
          detail:
            illegal.length === 0
              ? "each is a registry forwarder or voted its own vlCVX"
              : `${illegal.length} neither forwarder nor own-voter: ${illegal.slice(0, 3).map(shortAddr).join(", ")}`,
        },
      ])
    );

    const floorProblems = votiumPaid ? checkVotiumFloor(tokenAllocations, votiumPaid.payouts) : [votiumError];
    sections.push(
      printSection("votium payout floor", [
        {
          label: `${Object.keys(votiumPaid?.payouts ?? {}).length} paid, ${votiumPaid?.belowFloor.length ?? 0} under the floor`,
          ok: floorProblems.length === 0,
          detail:
            floorProblems.length === 0
              ? "each decision matches the attributed USD, paid wei ≡ attribution"
              : floorProblems.slice(0, 3).join("; "),
        },
      ])
    );

    const capResults: CheckResult[] = [];
    if (fileExists(claimedPath)) {
      const claimedPerToken: Record<string, bigint> = {};
      for (const side of Object.values<any>(readJSON(claimedPath))) {
        for (const b of Object.values<any>(side)) {
          claimedPerToken[lc(b.rewardToken)] = (claimedPerToken[lc(b.rewardToken)] ?? 0n) + BigInt(b.amount);
        }
      }
      for (const [t, v] of Object.entries<any>(log.totalRewardsPaid ?? {})) {
        const paid = BigInt(v);
        const claimed = claimedPerToken[lc(t)] ?? 0n;
        capResults.push({
          label: shortAddr(t),
          ok: paid <= claimed,
          detail: paid <= claimed ? `paid ${paid} ≤ claimed ${claimed}` : `paid ${paid} > claimed ${claimed}`,
        });
      }
    }
    sections.push(printSection("claimed cap (raw ≤ claimed, remainder = pool + dust)", capResults));

    const wdPath = bp(timestamp, "vlCVX/votium_thursday_withdrawal.json");
    const wdResults: CheckResult[] = [];
    if (fileExists(wdPath)) {
      const wd = readJSON(wdPath);
      const tokens = new Set([...Object.keys(wd.tokens ?? {}), ...Object.keys(log.totalRewardsPaid ?? {})].map(lc));
      let bad = 0;
      for (const t of tokens) {
        if ((wd.tokens?.[t] ?? "0") !== (log.totalRewardsPaid?.[t] ?? "0")) bad++;
      }
      wdResults.push({
        label: `${tokens.size} tokens`,
        ok: bad === 0,
        detail: bad === 0 ? "withdrawal ≡ totalRewardsPaid to the wei" : `${bad} tokens differ`,
      });
      // The log is the builder's own account; the recomputed totals are what
      // the merkle was just matched against.
      const staged: Record<string, bigint> = {};
      for (const [t, v] of Object.entries<any>(wd.tokens ?? {})) staged[lc(t)] = BigInt(v);
      const recomputed = votiumPaid?.totalsPerToken ?? {};
      const off = [...new Set([...Object.keys(staged), ...Object.keys(recomputed)])].filter(
        (t) => (staged[t] ?? 0n) !== (recomputed[t] ?? 0n)
      );
      wdResults.push({
        label: "vs recomputed raw payouts",
        ok: votiumPaid !== null && off.length === 0,
        detail:
          votiumPaid === null
            ? "raw payouts could not be recomputed"
            : off.length === 0
              ? "withdrawal ≡ recomputed totals to the wei"
              : `${off.length} tokens differ`,
      });
    } else {
      // The builder stages no withdrawal when no wallet reaches the floor.
      const nothingPaid =
        Object.keys(votiumPaid?.totalsPerToken ?? {}).length === 0 &&
        Object.keys(log.totalRewardsPaid ?? {}).length === 0;
      wdResults.push({
        label: "votium_thursday_withdrawal.json",
        ok: nothingPaid,
        detail: nothingPaid
          ? "absent, and no wallet reaches the floor — nothing to withdraw"
          : "missing while a votium log exists — the funding leg is unstaged",
      });
    }
    sections.push(printSection("thursday withdrawal", wdResults));
  } else {
    console.log("\n  (no votium forwarders data — non-claim week, votium checks skipped)");
  }

  const allOk = sections.every(Boolean);
  console.log(`\n${allOk ? "✅ ALL INVARIANTS HOLD" : "❌ INVARIANT VIOLATIONS — do not distribute"}\n`);
  process.exit(allOk ? 0 : 1);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
