/**
 * Tuesday delegators: sudden week-over-week changes and their on-chain cause.
 *
 * Compares each wallet's sCRVUSD payout with the previous Tuesday, keeps the
 * wallets that moved 20% or more against the median wallet, and reads the
 * chain for what explains each one: an expired vlCVX lock, a relock that came
 * after the delegate voted, a direct vote, a changed delegate or forwarding.
 *
 * Informational, never a gate: an expired lock is the holder's doing, not an
 * error. The AI review summarises the output and warns on a move that no
 * chain fact explains. Writes nothing to disk.
 *
 * Usage:
 *   pnpm tsx script/vlCVX/verify/delegatorsMovers.ts [--timestamp <ts>]
 */

import * as dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { formatUnits, parseAbi } from "viem";
import { getClient } from "../../utils/getClients";
import {
  CVX_GAUGE_DELEGATION,
  CVX_GAUGE_VOTE_HELPER,
  CVX_GAUGE_VOTE_PLATFORM_CURVE,
  CVX_GAUGE_VOTE_PLATFORM_FXN,
  VLCVX_ADDRESS,
  VOTIUM_FORWARDER,
  WEEK,
} from "../../utils/constants";
import { getBlockNumberByTimestamp } from "../../utils/chainUtils";
import { getForwardedDelegators } from "../../utils/delegationHelper";
import { isPooledDelegate } from "../../utils/delegationExact";
import { getContributingWeightsAtVoteRaw } from "../../utils/onChainDelegation";
import {
  loadDelegationArtifacts,
  mergeDelegationChainFiles,
} from "./delegatorsVerifyCore";
import {
  CAUSE_TEXT,
  Cause,
  Mover,
  PLATFORMS,
  Platform,
  PlatformFacts,
  WalletFacts,
  WeekAmounts,
  explainMover,
  findMovers,
  formatRelative,
} from "./delegatorsMoversCore";

dotenv.config();

/** How far back to look for the previous Tuesday distribution. */
const LOOKBACK_WEEKS = 4;
/** Chain reads are per wallet: a week with more movers than this is itself
 *  the anomaly, and the rest is reported as not analysed. */
const MAX_ANALYSED = 80;

const REPORTS_DIR = path.join(__dirname, "../../../bounties-reports");

const PLATFORM_ADDRESS: Record<Platform, string> = {
  curve: CVX_GAUGE_VOTE_PLATFORM_CURVE,
  fxn: CVX_GAUGE_VOTE_PLATFORM_FXN,
};

const ABI = parseAbi([
  "function proposals(uint256) view returns (uint48 startTime, uint48 endTime, uint48 epoch)",
  "function getVote(uint256, address) view returns (address[] gauges, uint256[] weights, bool voted, uint256 baseWeight, int256 adjustedWeight)",
  "function balanceAtEpochOf(uint256 epoch, address user) view returns (uint256)",
  "function lockedBalances(address user) view returns (uint256 total, uint256 unlockable, uint256 locked, (uint112 amount, uint112 boosted, uint32 unlockTime)[] lockData)",
  "function getDelegateAtEpoch(address user, uint256 epoch) view returns (address)",
]);

const parseTimestamp = (argv: string[]): number => {
  const i = argv.indexOf("--timestamp");
  if (i !== -1 && argv[i + 1]) return Number.parseInt(argv[i + 1], 10);
  return Math.floor(Date.now() / 1000 / WEEK) * WEEK;
};

interface Week {
  period: number;
  pot: bigint;
  amounts: WeekAmounts;
}

const loadWeek = (period: number): Week | null => {
  const file = path.join(
    REPORTS_DIR,
    String(period),
    "vlCVX",
    "delegators_split_breakdown.json"
  );
  if (!fs.existsSync(file)) return null;
  const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  if (!raw.perWallet || raw.availableForDistribution === undefined) {
    throw new Error(
      `${file}: no perWallet / availableForDistribution — breakdown format not understood`
    );
  }
  const amounts: WeekAmounts = {};
  for (const [wallet, entry] of Object.entries(raw.perWallet) as [string, any][]) {
    if (entry?.total === undefined) {
      throw new Error(`${file}: wallet ${wallet} has no total`);
    }
    amounts[wallet.toLowerCase()] = BigInt(entry.total);
  }
  return { period, pot: BigInt(raw.availableForDistribution), amounts };
};

interface Round {
  proposalId: number;
  epoch: number;
  /** Pooled Stake DAO delegates present in the artifact (lowercase). */
  delegates: string[];
  /** Wallets paid through the pooled Tuesday pot on this platform. */
  pooled: Set<string>;
}

const loadRound = (period: number, platform: Platform): Round | null => {
  const files = loadDelegationArtifacts(
    path.join(REPORTS_DIR, String(period), "vlCVX", platform)
  );
  if (files.length === 0) return null;
  const [main] = files;
  if (main.proposalId === undefined || main.snapshotBlock === undefined) return null;
  const merged = mergeDelegationChainFiles(files.map((f) => f.summary));
  const delegates = Object.keys(merged).filter(isPooledDelegate);
  const pooled = new Set<string>();
  for (const d of delegates) {
    for (const w of Object.keys(merged[d].forwarders)) pooled.add(w);
  }
  return {
    proposalId: Number(main.proposalId),
    epoch: Number(main.snapshotBlock),
    delegates,
    pooled,
  };
};

const fmt = (wei: bigint, digits = 2): string =>
  Number(formatUnits(wei, 18)).toFixed(digits);

const pctChange = (prev: bigint, cur: bigint): string => {
  if (prev === 0n) return "n/a";
  const bps = ((cur - prev) * 10_000n) / prev;
  const pct = Number(bps) / 100;
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
};

/** Weight each wallet contributed to the pooled delegates' ballot. */
const contributingWeights = async (
  round: Round,
  platform: Platform,
  wallets: string[],
  client: any
): Promise<Record<string, bigint>> => {
  const out: Record<string, bigint> = Object.fromEntries(wallets.map((w) => [w, 0n]));
  for (const delegate of round.delegates) {
    const weights = await getContributingWeightsAtVoteRaw(
      CVX_GAUGE_VOTE_HELPER,
      PLATFORM_ADDRESS[platform],
      round.proposalId,
      delegate,
      wallets,
      client
    );
    for (const w of wallets) out[w] += weights[w] ?? 0n;
  }
  return out;
};

const ownVotes = async (
  round: Round,
  platform: Platform,
  wallets: string[],
  client: any
): Promise<Record<string, boolean>> => {
  const results = (await client.multicall({
    allowFailure: false,
    contracts: wallets.map((w) => ({
      address: PLATFORM_ADDRESS[platform] as `0x${string}`,
      abi: ABI,
      functionName: "getVote",
      args: [BigInt(round.proposalId), w],
    })),
  })) as [string[], bigint[], boolean, bigint, bigint][];
  return Object.fromEntries(wallets.map((w, i) => [w, results[i][2]]));
};

const collectFacts = async (
  wallets: string[],
  rounds: Record<Platform, { previous: Round | null; current: Round | null }>,
  client: any
): Promise<Record<string, WalletFacts>> => {
  const reference = rounds.curve.current ?? rounds.fxn.current;
  if (!reference) throw new Error("no delegation artifact for the current period");
  const platformOfReference: Platform = rounds.curve.current ? "curve" : "fxn";

  const [, endTime] = (await client.readContract({
    address: PLATFORM_ADDRESS[platformOfReference] as `0x${string}`,
    abi: ABI,
    functionName: "proposals",
    args: [BigInt(reference.proposalId)],
  })) as [number, number, number];
  const endBlock = await getBlockNumberByTimestamp(Number(endTime), "after", 1);

  const lockState = (await client.multicall({
    allowFailure: false,
    contracts: wallets.flatMap((w) => [
      {
        address: VLCVX_ADDRESS as `0x${string}`,
        abi: ABI,
        functionName: "balanceAtEpochOf",
        args: [BigInt(reference.epoch), w],
      },
      {
        address: VLCVX_ADDRESS as `0x${string}`,
        abi: ABI,
        functionName: "lockedBalances",
        args: [w],
      },
      {
        address: CVX_GAUGE_DELEGATION as `0x${string}`,
        abi: ABI,
        functionName: "getDelegateAtEpoch",
        args: [w, BigInt(reference.epoch)],
      },
    ]),
  })) as any[];
  const forwardedTo = await getForwardedDelegators(wallets, endBlock);

  const facts: Record<string, WalletFacts> = {};
  wallets.forEach((w, i) => {
    facts[w] = {
      platforms: {},
      activeAtVoteEpochNow: lockState[i * 3] as bigint,
      unlockable: (lockState[i * 3 + 1] as [bigint, bigint, bigint, unknown])[1],
      delegatesToStakeDao: isPooledDelegate(lockState[i * 3 + 2] as string),
      forwardsToStakeDao:
        forwardedTo[i].toLowerCase() === VOTIUM_FORWARDER.toLowerCase(),
    };
  });

  for (const platform of PLATFORMS) {
    const { previous, current } = rounds[platform];
    if (!previous || !current) continue;
    const sameVote = previous.proposalId === current.proposalId;
    const weightCurrent = await contributingWeights(current, platform, wallets, client);
    const votedCurrent = await ownVotes(current, platform, wallets, client);
    const weightPrevious = sameVote
      ? weightCurrent
      : await contributingWeights(previous, platform, wallets, client);
    const votedPrevious = sameVote
      ? votedCurrent
      : await ownVotes(previous, platform, wallets, client);
    for (const w of wallets) {
      const entry: PlatformFacts = {
        pooledPrevious: previous.pooled.has(w),
        pooledCurrent: current.pooled.has(w),
        weightPrevious: weightPrevious[w],
        weightCurrent: weightCurrent[w],
        votedPrevious: votedPrevious[w],
        votedCurrent: votedCurrent[w],
      };
      facts[w].platforms[platform] = entry;
    }
  }
  return facts;
};

const ARROW: Record<Mover["kind"], string> = {
  drop: "▼",
  exit: "▼",
  rise: "▲",
  entry: "▲",
};

const describeWeights = (facts: WalletFacts): string => {
  const parts: string[] = [];
  for (const platform of PLATFORMS) {
    const f = facts.platforms[platform];
    if (!f) continue;
    parts.push(
      `${platform} weight ${fmt(f.weightPrevious, 1)} → ${fmt(f.weightCurrent, 1)} vlCVX`
    );
  }
  if (facts.unlockable > 0n) {
    parts.push(`${fmt(facts.unlockable, 1)} CVX expired, not relocked`);
  }
  return parts.join(" · ");
};

(async () => {
  const period = parseTimestamp(process.argv.slice(2));
  const current = loadWeek(period);
  if (!current) {
    // Thursday (voters) runs reach this check before the Tuesday breakdown exists.
    console.log(
      `No delegators breakdown for period ${period} — nothing to compare (skipping).`
    );
    return;
  }

  let previous: Week | null = null;
  for (let i = 1; i <= LOOKBACK_WEEKS && !previous; i++) {
    previous = loadWeek(period - i * WEEK);
  }
  if (!previous) {
    console.log(
      `No delegators breakdown in the ${LOOKBACK_WEEKS} weeks before ${period} — nothing to compare (skipping).`
    );
    return;
  }

  const { baselinePpm, movers } = findMovers(previous.amounts, current.amounts);
  const count = (w: Week) => Object.keys(w.amounts).length;

  console.log(`Tuesday delegators, period ${period} vs ${previous.period}`);
  console.log(
    `Pot: ${fmt(previous.pot)} → ${fmt(current.pot)} sCRVUSD (${pctChange(previous.pot, current.pot)})`
  );
  console.log(`Wallets paid: ${count(previous)} → ${count(current)}`);
  console.log(
    `Median wallet: ${baselinePpm === null ? "n/a" : formatRelative(baselinePpm)} vs previous week`
  );

  const rounds = Object.fromEntries(
    PLATFORMS.map((p) => [
      p,
      { previous: loadRound(previous!.period, p), current: loadRound(period, p) },
    ])
  ) as Record<Platform, { previous: Round | null; current: Round | null }>;
  const curveRounds = rounds.curve;
  if (curveRounds.previous && curveRounds.current) {
    const same = curveRounds.previous.proposalId === curveRounds.current.proposalId;
    console.log(
      same
        ? `Same vote as the previous week (proposal ${curveRounds.current.proposalId}): weights cannot have moved`
        : `New vote: proposal ${curveRounds.previous.proposalId} (epoch ${curveRounds.previous.epoch}) → ${curveRounds.current.proposalId} (epoch ${curveRounds.current.epoch})`
    );
  }

  if (movers.length === 0) {
    console.log(`\n✅ No wallet moved 20% or more against the median wallet.`);
    return;
  }

  const analysed = movers.slice(0, MAX_ANALYSED);
  const client = await getClient(1);
  const facts = await collectFacts(
    analysed.map((m) => m.address),
    rounds,
    client
  );

  const byCause = new Map<Cause, number>();
  const unexplained: Mover[] = [];
  let idleCvx = 0n;
  let idleWallets = 0;
  const lines: string[] = [];
  for (const mover of analysed) {
    const f = facts[mover.address];
    const causes = explainMover(mover, f);
    for (const c of causes) byCause.set(c, (byCause.get(c) ?? 0) + 1);
    if (causes.includes("UNEXPLAINED")) unexplained.push(mover);
    if (causes.includes("LOCK_EXPIRED_NOT_RELOCKED")) {
      idleCvx += f.unlockable;
      idleWallets += 1;
    }
    lines.push(
      `${ARROW[mover.kind]} ${mover.address} ${fmt(mover.previous)} → ${fmt(mover.current)} sCRVUSD ` +
        `(${mover.kind}, ${formatRelative(mover.relativePpm)} vs median) · ` +
        `${causes.join(" + ")} · ${describeWeights(f)}`
    );
  }

  const down = movers.filter((m) => m.kind === "drop" || m.kind === "exit").length;
  console.log(
    `\nSudden changes (20% or more against the median wallet): ${movers.length} ` +
      `— ${down} down, ${movers.length - down} up`
  );
  for (const line of lines) console.log(line);

  console.log(`\nCauses:`);
  for (const [cause, n] of [...byCause.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${n} × ${cause} — ${CAUSE_TEXT[cause]}`);
  }
  if (idleWallets > 0) {
    console.log(
      `Expired and not relocked: ${fmt(idleCvx, 0)} CVX across ${idleWallets} wallet(s) — these keep earning less until relocked.`
    );
  }

  const notAnalysed = movers.length - analysed.length;
  if (notAnalysed > 0) {
    console.log(
      `\n⚠️ ${notAnalysed} smaller change(s) not analysed (cap ${MAX_ANALYSED}) — this many movers is unusual.`
    );
  }
  if (unexplained.length > 0) {
    console.log(
      `\n⚠️ ${unexplained.length} change(s) with no on-chain cause: ` +
        unexplained.map((m) => m.address).join(", ")
    );
  } else if (notAnalysed === 0) {
    console.log(`\n✅ Every sudden change has an on-chain cause.`);
  }
})().catch((error) => {
  console.error(`delegatorsMovers failed: ${(error as Error).message}`);
  process.exit(1);
});
