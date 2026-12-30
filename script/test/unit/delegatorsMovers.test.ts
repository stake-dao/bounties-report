/**
 * Week-over-week changes in the Tuesday delegators payout: which wallets
 * count as a sudden change, and which on-chain fact explains each one.
 */
import { describe, expect, it } from "vitest";
import {
  Mover,
  PlatformFacts,
  WalletFacts,
  explainMover,
  findMovers,
} from "../../vlCVX/verify/delegatorsMoversCore";

const E18 = 10n ** 18n;
const A = "0xa000000000000000000000000000000000000001";
const B = "0xb000000000000000000000000000000000000002";
const C = "0xc000000000000000000000000000000000000003";
const D = "0xd000000000000000000000000000000000000004";
const F = "0xf000000000000000000000000000000000000005";

describe("findMovers", () => {
  it("ignores a move every wallet shares and keeps the wallet that diverges", () => {
    // The pot shrank 10% for everyone; only D lost more than that.
    const previous = { [A]: 100n * E18, [B]: 200n * E18, [C]: 50n * E18, [D]: 40n * E18 };
    const current = { [A]: 90n * E18, [B]: 180n * E18, [C]: 45n * E18, [D]: 18n * E18 };
    const { baselinePpm, movers } = findMovers(previous, current);
    expect(baselinePpm).toBe(900_000);
    expect(movers).toEqual([
      { address: D, previous: 40n * E18, current: 18n * E18, kind: "drop", relativePpm: 500_000 },
    ]);
  });

  it("flags a 20% drop and its matching 25% rise, not a move just inside", () => {
    const previous = { [A]: 100n * E18, [B]: 100n * E18, [C]: 100n * E18, [D]: 100n * E18, [F]: 100n * E18 };
    const current = { [A]: 100n * E18, [B]: 80n * E18, [C]: 81n * E18, [D]: 125n * E18, [F]: 124n * E18 };
    const kinds = Object.fromEntries(
      findMovers(previous, current).movers.map((m) => [m.address, m.kind])
    );
    expect(kinds).toEqual({ [B]: "drop", [D]: "rise" });
  });

  it("reports wallets that enter or leave, and skips dust", () => {
    const previous = { [A]: 10n * E18, [B]: 5n * E18, [D]: E18 / 2n };
    const current = { [A]: 10n * E18, [C]: 7n * E18, [F]: E18 / 2n };
    const { movers } = findMovers(previous, current);
    expect(movers.map((m) => [m.address, m.kind])).toEqual([
      [C, "entry"],
      [B, "exit"],
    ]);
  });
});

const platform = (over: Partial<PlatformFacts> = {}): PlatformFacts => ({
  pooledPrevious: true,
  pooledCurrent: true,
  weightPrevious: 8_000n * E18,
  weightCurrent: 8_000n * E18,
  votedPrevious: false,
  votedCurrent: false,
  ...over,
});

const facts = (
  curve: Partial<PlatformFacts>,
  fxn: Partial<PlatformFacts>,
  over: Partial<Omit<WalletFacts, "platforms">> = {}
): WalletFacts => ({
  platforms: { curve: platform(curve), fxn: platform(fxn) },
  activeAtVoteEpochNow: 8_000n * E18,
  unlockable: 0n,
  forwardsToStakeDao: true,
  delegatesToStakeDao: true,
  ...over,
});

const drop: Mover = { address: A, previous: 20n * E18, current: 10n * E18, kind: "drop", relativePpm: 500_000 };
const rise: Mover = { address: A, previous: 10n * E18, current: 20n * E18, kind: "rise", relativePpm: 2_000_000 };
const halved = { weightCurrent: 4_000n * E18 };

describe("explainMover", () => {
  it("names an expired lock that is still not relocked", () => {
    const f = facts(halved, halved, {
      activeAtVoteEpochNow: 4_000n * E18,
      unlockable: 4_000n * E18,
    });
    expect(explainMover(drop, f)).toEqual(["LOCK_EXPIRED_NOT_RELOCKED"]);
  });

  it("names an expired lock once the CVX was withdrawn or relocked later", () => {
    const f = facts(halved, halved, { activeAtVoteEpochNow: 4_000n * E18 });
    expect(explainMover(drop, f)).toEqual(["LOCK_EXPIRED"]);
  });

  it("names a relock that came after the delegate voted, even with CVX still expired", () => {
    // The chain now shows 8,000 at the vote epoch, the ballot counted 4,000.
    const f = facts(halved, halved, { unlockable: 500n * E18 });
    expect(explainMover(drop, f)).toEqual(["COUNTED_AFTER_VOTE"]);
  });

  it("names a direct vote on one platform only when it is new this round", () => {
    const gone = { pooledCurrent: false, weightCurrent: 0n, votedCurrent: true };
    expect(explainMover(drop, facts(gone, {}))).toEqual(["DIRECT_VOTE"]);
    // Voting itself on both rounds changes nothing between them.
    const always = { ...gone, pooledPrevious: false, weightPrevious: 0n, votedPrevious: true };
    expect(explainMover(drop, facts(always, {}))).toEqual(["SINGLE_PLATFORM_MIX"]);
  });

  it("names a changed delegate and stopped forwarding", () => {
    const gone = { pooledCurrent: false, weightCurrent: 0n };
    const f = facts(gone, gone, { delegatesToStakeDao: false, forwardsToStakeDao: false });
    expect(explainMover({ ...drop, kind: "exit", current: 0n, relativePpm: null }, f)).toEqual([
      "CHANGED_DELEGATE",
      "STOPPED_FORWARDING",
    ]);
  });

  it("explains a rise by more vlCVX, a returning voter or new forwarding", () => {
    const more = { weightPrevious: 4_000n * E18 };
    expect(explainMover(rise, facts(more, more))).toEqual(["MORE_VLCVX"]);
    const back = { pooledPrevious: false, weightPrevious: 0n, votedPrevious: true };
    expect(explainMover(rise, facts(back, {}))).toEqual(["STOPPED_DIRECT_VOTE", "MORE_VLCVX"]);
    const forwards = { pooledPrevious: false };
    expect(explainMover(rise, facts(forwards, forwards))).toEqual(["STARTED_FORWARDING"]);
  });

  it("leaves a move unexplained when weight and route are the same on both votes", () => {
    expect(explainMover(drop, facts({}, {}))).toEqual(["UNEXPLAINED"]);
    expect(explainMover(rise, facts({}, {}))).toEqual(["UNEXPLAINED"]);
    // A drop is not explained by the wallet holding more vlCVX.
    const more = { weightPrevious: 4_000n * E18 };
    expect(explainMover(drop, facts(more, more))).toEqual(["UNEXPLAINED"]);
  });
});
