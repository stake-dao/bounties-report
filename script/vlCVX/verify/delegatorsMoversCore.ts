/**
 * Pure core of the Tuesday delegators week-over-week check: which wallets'
 * sCRVUSD payout moved suddenly, and which on-chain fact explains it.
 *
 * The delegator gates already prove each amount against chain state. This
 * answers the question a holder asks afterwards — "why did I get half of last
 * week?" — and surfaces a move that no chain fact explains.
 */

export type Platform = "curve" | "fxn";
export const PLATFORMS: Platform[] = ["curve", "fxn"];

/** One Tuesday distribution: wallet (lowercase) -> sCRVUSD wei paid that week. */
export type WeekAmounts = Record<string, bigint>;

export type MoverKind = "drop" | "rise" | "exit" | "entry";

export interface Mover {
  address: string;
  previous: bigint;
  current: bigint;
  kind: MoverKind;
  /** current/previous divided by the median wallet's ratio, in ppm
   *  (1_000_000 = moved like everyone else). null for an entry or an exit. */
  relativePpm: number | null;
}

export interface MoversResult {
  /** Median current/previous ratio in ppm, null when no wallet has both weeks. */
  baselinePpm: number | null;
  movers: Mover[];
}

const PPM = 1_000_000n;
/** A wallet moved when it diverges from the median wallet by 20% or more. */
export const DEFAULT_THRESHOLD_PPM = 200_000;
/** Below 1 sCRVUSD in both weeks a wallet is noise. */
export const DEFAULT_DUST_WEI = 10n ** 18n;

const abs = (x: bigint): bigint => (x < 0n ? -x : x);

/**
 * Wallets whose payout moved against the median wallet. Dividing by the
 * median removes what moved everyone at once (a smaller or larger pot), so
 * only wallet-specific changes remain.
 */
export const findMovers = (
  previous: WeekAmounts,
  current: WeekAmounts,
  opts: { thresholdPpm?: number; dustWei?: bigint } = {}
): MoversResult => {
  const thresholdPpm = BigInt(opts.thresholdPpm ?? DEFAULT_THRESHOLD_PPM);
  const dustWei = opts.dustWei ?? DEFAULT_DUST_WEI;
  const wallets = [...new Set([...Object.keys(previous), ...Object.keys(current)])];

  const ratios: bigint[] = [];
  for (const w of wallets) {
    const prev = previous[w] ?? 0n;
    const cur = current[w] ?? 0n;
    if (prev >= dustWei && cur >= dustWei) ratios.push((cur * PPM) / prev);
  }
  ratios.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const baseline = ratios.length > 0 ? ratios[Math.floor(ratios.length / 2)] : null;

  // Symmetric bounds: a 20% drop is x0.8, the matching rise is x1.25.
  const lowPpm = PPM - thresholdPpm;
  const highPpm = (PPM * PPM) / lowPpm;

  const movers: Mover[] = [];
  for (const w of wallets) {
    const prev = previous[w] ?? 0n;
    const cur = current[w] ?? 0n;
    if (prev < dustWei && cur < dustWei) continue;
    if (prev === 0n) {
      movers.push({ address: w, previous: prev, current: cur, kind: "entry", relativePpm: null });
      continue;
    }
    if (cur === 0n) {
      movers.push({ address: w, previous: prev, current: cur, kind: "exit", relativePpm: null });
      continue;
    }
    if (baseline === null || baseline === 0n) continue;
    const relative = (((cur * PPM) / prev) * PPM) / baseline;
    if (relative <= lowPpm) {
      movers.push({ address: w, previous: prev, current: cur, kind: "drop", relativePpm: Number(relative) });
    } else if (relative >= highPpm) {
      movers.push({ address: w, previous: prev, current: cur, kind: "rise", relativePpm: Number(relative) });
    }
  }

  movers.sort((a, b) => {
    const da = abs(a.current - a.previous);
    const db = abs(b.current - b.previous);
    if (da !== db) return da > db ? -1 : 1;
    return a.address < b.address ? -1 : 1;
  });
  return { baselinePpm: baseline === null ? null : Number(baseline), movers };
};

/** What the chain says about one wallet on one gauge platform, for the vote
 *  that paid the previous Tuesday and the vote that paid this one. */
export interface PlatformFacts {
  /** Paid through the pooled Tuesday pot on this platform (artifact group). */
  pooledPrevious: boolean;
  pooledCurrent: boolean;
  /** vlCVX the Stake DAO delegate's ballot counted for this wallet. */
  weightPrevious: bigint;
  weightCurrent: bigint;
  /** The wallet cast its own ballot, so the delegate did not vote for it. */
  votedPrevious: boolean;
  votedCurrent: boolean;
}

export interface WalletFacts {
  platforms: Partial<Record<Platform, PlatformFacts>>;
  /** vlCVX.balanceAtEpochOf(current vote epoch) read now. Above the counted
   *  weight when the wallet relocked or synced after the delegate voted. */
  activeAtVoteEpochNow: bigint;
  /** Expired CVX neither withdrawn nor relocked. */
  unlockable: bigint;
  /** Votium registry still points to Stake DAO's forwarder. */
  forwardsToStakeDao: boolean;
  /** Delegate at the current vote epoch is a Stake DAO pooled delegate. */
  delegatesToStakeDao: boolean;
}

export type Cause =
  | "DIRECT_VOTE"
  | "STOPPED_FORWARDING"
  | "CHANGED_DELEGATE"
  | "LOCK_EXPIRED_NOT_RELOCKED"
  | "LOCK_EXPIRED"
  | "COUNTED_AFTER_VOTE"
  | "STOPPED_DIRECT_VOTE"
  | "STARTED_FORWARDING"
  | "MORE_VLCVX"
  | "SINGLE_PLATFORM_MIX"
  | "UNEXPLAINED";

export const CAUSE_TEXT: Record<Cause, string> = {
  DIRECT_VOTE: "voted itself this round, paid in raw tokens on Thursday",
  STOPPED_FORWARDING: "no longer forwards Votium to Stake DAO, paid raw on Thursday",
  CHANGED_DELEGATE: "no longer delegates to Stake DAO",
  LOCK_EXPIRED_NOT_RELOCKED: "part of its vlCVX lock expired and is still not relocked",
  LOCK_EXPIRED: "part of its vlCVX lock expired (withdrawn or relocked since)",
  COUNTED_AFTER_VOTE: "relocked or synced after the delegate voted, counts from the next round",
  STOPPED_DIRECT_VOTE: "voted itself last round, back in the delegated vote",
  STARTED_FORWARDING: "started forwarding Votium to Stake DAO",
  MORE_VLCVX: "more vlCVX counted in the delegate's vote",
  SINGLE_PLATFORM_MIX: "pooled on one platform only, follows that platform's part of the pot",
  UNEXPLAINED: "no on-chain cause found",
};

/** Weights are synced in 0.1 vlCVX steps; ignore moves under 2%. */
const WEIGHT_TOLERANCE_PPM = 20_000n;
const ONE = 10n ** 18n;

const lower = (a: bigint, b: bigint): boolean =>
  a * PPM < b * (PPM - WEIGHT_TOLERANCE_PPM);

/**
 * Every on-chain fact that explains a mover, in the direction it moved.
 * ["UNEXPLAINED"] when none does — that is the case a person must look at.
 */
export const explainMover = (mover: Mover, facts: WalletFacts): Cause[] => {
  const causes = new Set<Cause>();
  const down = mover.kind === "drop" || mover.kind === "exit";
  const entries = PLATFORMS.flatMap((p) => {
    const f = facts.platforms[p];
    return f ? [f] : [];
  });

  for (const f of entries) {
    if (down) {
      if (f.votedCurrent && !f.votedPrevious) {
        causes.add("DIRECT_VOTE");
        continue;
      }
      if (f.votedCurrent || !facts.delegatesToStakeDao) continue;
      if (lower(f.weightCurrent, f.weightPrevious)) {
        const counted = f.weightCurrent;
        const margin = (counted * WEIGHT_TOLERANCE_PPM) / PPM + ONE;
        if (facts.activeAtVoteEpochNow > counted + margin) {
          causes.add("COUNTED_AFTER_VOTE");
        } else if (facts.unlockable > 0n) {
          causes.add("LOCK_EXPIRED_NOT_RELOCKED");
        } else {
          causes.add("LOCK_EXPIRED");
        }
      }
    } else {
      if (f.votedPrevious && !f.votedCurrent) causes.add("STOPPED_DIRECT_VOTE");
      if (
        f.pooledCurrent &&
        !f.pooledPrevious &&
        !f.votedPrevious &&
        f.weightPrevious > 0n
      ) {
        causes.add("STARTED_FORWARDING");
      }
      if (lower(f.weightPrevious, f.weightCurrent)) causes.add("MORE_VLCVX");
    }
  }

  if (down) {
    if (!facts.delegatesToStakeDao) causes.add("CHANGED_DELEGATE");
    if (!facts.forwardsToStakeDao && entries.some((f) => f.pooledPrevious)) {
      causes.add("STOPPED_FORWARDING");
    }
  }

  // Same weight and same route on both votes: only a wallet pooled on a
  // single platform can still move, with that platform's part of the pot.
  if (causes.size === 0) {
    const pooled = entries.filter((f) => f.pooledCurrent);
    const sameRoute = entries.every((f) => f.pooledCurrent === f.pooledPrevious);
    if (sameRoute && pooled.length === 1 && entries.length > 1) {
      causes.add("SINGLE_PLATFORM_MIX");
    }
  }

  return causes.size > 0 ? [...causes] : ["UNEXPLAINED"];
};

/** Relative move against the median wallet, e.g. "-47%" or "+38%". */
export const formatRelative = (relativePpm: number | null): string => {
  if (relativePpm === null) return "n/a";
  const pct = Math.round((relativePpm - 1_000_000) / 10_000);
  return `${pct > 0 ? "+" : ""}${pct}%`;
};
