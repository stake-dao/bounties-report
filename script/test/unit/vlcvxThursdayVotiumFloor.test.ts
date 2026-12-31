/**
 * The Thursday reconstruction must apply the builder's Votium payout floor.
 *
 * Each case stages a claim round the way createCombinedMerkle does (same
 * computeVotiumRawPayouts call, same floor, same merkle generator), then runs
 * script/vlCVX/verify/reconstructDistribution.ts, the check the workflow runs
 * right after the build.
 *
 * The round is written under a period far in the future and removed after each
 * case. No leaf is dropped, so the check reads no chain data. A run killed
 * half-way can leave that period behind: delete bounties-reports/5443804800,
 * bounties-reports/5443200000 and weekly-bounties/5443804800 by hand.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { generateMerkleTree } from "../../shared/merkle/generateMerkleTree";
import { computeVotiumRawPayouts, MIN_VOTIUM_RAW_PAYOUT_USD } from "../../utils/votiumRawPayouts";
import { checkVotiumFloor, VOTIUM_FLOOR_USD } from "../../vlCVX/verify/reconstructDistribution";

const ROOT = path.join(__dirname, "../../..");
const WEEK = 604800;
const PERIOD = WEEK * 9001;
const PREVIOUS = PERIOD - WEEK;
const TOKEN = "0x01791F726B4103694969820be083196cC7c045fF";
const BIG = "0xAAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa";
const SMALL = "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB";
const OLD = "0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC";

const reports = (period: number) => path.join(ROOT, "bounties-reports", String(period));
const weekly = (period: number) => path.join(ROOT, "weekly-bounties", String(period));
const staged = [reports(PERIOD), reports(PREVIOUS), weekly(PERIOD)];
const write = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
};
// Set once the staging directories are known to be ours to create and remove.
let owned = false;
const cleanup = () => {
  if (!owned) return;
  for (const dir of staged) rmSync(dir, { recursive: true, force: true });
};

type Owed = Record<string, { wei: string; usd: number }>;

/** One Thursday claim round: who Votium owes, in wei and USD. */
function stageRound(owed: Owed, options: { withdrawal?: boolean } = {}) {
  const previousClaims = { [OLD]: { [TOKEN]: "1000" } };
  write(path.join(reports(PREVIOUS), "vlCVX/vlcvx_merkle.json"), generateMerkleTree(previousClaims));

  const tokenAllocations = Object.fromEntries(
    Object.entries(owed).map(([wallet, { wei, usd }]) => [wallet, { [TOKEN]: { amountWei: wei, usd } }]),
  );
  const forwardersData = {
    tokenAllocations,
    curveVotes: Object.fromEntries(Object.keys(owed).map((wallet) => [wallet, {}])),
  };
  const total = Object.values(owed).reduce((sum, { wei }) => sum + BigInt(wei), 0n);
  const claimedBounties = { curve: { "0": { rewardToken: TOKEN, amount: total.toString() } } };
  write(path.join(weekly(PERIOD), "votium/forwarders_voted_rewards.json"), forwardersData);
  write(path.join(weekly(PERIOD), "votium/claimed_bounties_convex.json"), claimedBounties);

  const raw = computeVotiumRawPayouts({
    claimedBounties,
    minimumPayoutUsd: MIN_VOTIUM_RAW_PAYOUT_USD,
    tokenAllocations,
  });
  const combined: Record<string, Record<string, string>> = structuredClone(previousClaims);
  for (const [wallet, tokens] of Object.entries(raw.payouts)) {
    for (const [token, amount] of Object.entries(tokens)) (combined[wallet] ??= {})[token] = amount.toString();
  }
  write(path.join(reports(PERIOD), "vlCVX/vlcvx_merkle.json"), generateMerkleTree(combined));

  const totalRewardsPaid = Object.fromEntries(
    Object.entries(raw.totalsPerToken).map(([token, amount]) => [token, amount.toString()]),
  );
  write(path.join(reports(PERIOD), "vlCVX/curve/votium_forwarders_log.json"), {
    timestamp: PERIOD,
    forwardersData,
    totalRewardsPaid,
    addressesPaid: Object.keys(raw.payouts),
    platformsPaid: {},
    belowFloor: raw.belowFloor,
  });
  // The builder stages the withdrawal only when something is paid.
  const paysSomething = Object.keys(raw.totalsPerToken).length > 0;
  if (options.withdrawal ?? paysSomething) {
    write(path.join(reports(PERIOD), "vlCVX/votium_thursday_withdrawal.json"), {
      period: PERIOD,
      tokens: totalRewardsPaid,
    });
  }
  return raw;
}

/** Pays a wallet the builder left out, as a list built without the floor would. */
function payAnyway(wallet: string, wei: string) {
  write(
    path.join(reports(PERIOD), "vlCVX/vlcvx_merkle.json"),
    generateMerkleTree({ [OLD]: { [TOKEN]: "1000" }, [BIG]: { [TOKEN]: "600" }, [wallet]: { [TOKEN]: wei } }),
  );
}

/** The printed row of one check, e.g. "direct + raw deleg + votium vs merkle". */
const row = (output: string, label: string) => output.split("\n").find((line) => line.includes(label)) ?? "";

const runCheck = () => {
  const result = spawnSync(
    "pnpm",
    ["exec", "tsx", "script/vlCVX/verify/reconstructDistribution.ts", "--timestamp", String(PERIOD)],
    { cwd: ROOT, encoding: "utf8", env: { ...process.env, FORCE_COLOR: "0" } },
  );
  return { status: result.status, output: result.stdout + result.stderr };
};

beforeAll(() => {
  for (const dir of staged) {
    if (existsSync(dir)) throw new Error(`${dir} already exists; refusing to overwrite`);
  }
  owned = true;
});
afterEach(cleanup);
afterAll(cleanup);

describe("vlCVX Thursday reconstruction and the Votium payout floor", () => {
  it("accepts a round where every wallet reaches the floor", () => {
    const raw = stageRound({ [BIG]: { wei: "600", usd: 40 }, [SMALL]: { wei: "400", usd: 1.01 } });
    expect(raw.belowFloor).toEqual([]);
    const check = runCheck();
    expect(check.output).toContain("ALL INVARIANTS HOLD");
    expect(check.status).toBe(0);
  }, 120_000);

  it("accepts a round where one wallet is under the floor and is left unpaid", () => {
    const raw = stageRound({ [BIG]: { wei: "600", usd: 40 }, [SMALL]: { wei: "400", usd: 0.99 } });
    expect(raw.belowFloor).toEqual([SMALL.toLowerCase()]);
    const check = runCheck();
    expect(check.output).toContain("ALL INVARIANTS HOLD");
    expect(check.status).toBe(0);
  }, 120_000);

  it("accepts a round where no wallet reaches the floor and no withdrawal is staged", () => {
    const raw = stageRound({ [SMALL]: { wei: "400", usd: 0.5 } });
    expect(raw.payouts).toEqual({});
    const check = runCheck();
    expect(check.output).toContain("ALL INVARIANTS HOLD");
    expect(check.status).toBe(0);
  }, 120_000);

  it("refuses a list that pays a wallet under the floor", () => {
    stageRound({ [BIG]: { wei: "600", usd: 40 }, [SMALL]: { wei: "400", usd: 0.99 } });
    payAnyway(SMALL, "400");
    const check = runCheck();
    expect(row(check.output, "vs merkle")).toContain("1 mismatched");
    expect(check.output).toContain("INVARIANT VIOLATIONS");
    expect(check.status).toBe(1);
  }, 120_000);

  it("refuses a missing withdrawal when a wallet is paid", () => {
    stageRound({ [BIG]: { wei: "600", usd: 40 } }, { withdrawal: false });
    const check = runCheck();
    expect(row(check.output, "votium_thursday_withdrawal.json")).toContain("the funding leg is unstaged");
    expect(check.output).toContain("INVARIANT VIOLATIONS");
    expect(check.status).toBe(1);
  }, 120_000);

  it("refuses a withdrawal that differs from what the list pays", () => {
    stageRound({ [BIG]: { wei: "600", usd: 40 } });
    const totalRewardsPaid = { [TOKEN.toLowerCase()]: "599" };
    write(path.join(reports(PERIOD), "vlCVX/votium_thursday_withdrawal.json"), { period: PERIOD, tokens: totalRewardsPaid });
    const check = runCheck();
    expect(row(check.output, "vs recomputed raw payouts")).toContain("1 tokens differ");
    expect(check.status).toBe(1);
  }, 120_000);

  it("reports a claim round whose claims file is missing, and still prints the other checks", () => {
    stageRound({ [BIG]: { wei: "600", usd: 40 } });
    rmSync(path.join(weekly(PERIOD), "votium/claimed_bounties_convex.json"));
    const check = runCheck();
    expect(row(check.output, "under the floor")).toContain("claimed_bounties_convex.json is missing");
    expect(row(check.output, "vs merkle")).toContain("1 mismatched");
    expect(check.status).toBe(1);
  }, 120_000);
});

describe("the check's own judgement of the floor", () => {
  const token = TOKEN.toLowerCase();
  const big = BIG.toLowerCase();
  const small = SMALL.toLowerCase();
  const owed = (usdBig: number, usdSmall: number) => ({
    [BIG]: { [TOKEN]: { amountWei: "600", usd: usdBig } },
    [SMALL]: { [TOKEN]: { amountWei: "400", usd: usdSmall } },
  });

  it("uses the same floor as the builder", () => {
    expect(VOTIUM_FLOOR_USD).toBe(MIN_VOTIUM_RAW_PAYOUT_USD);
  });

  it("accepts the builder's decision on both sides of the floor", () => {
    expect(checkVotiumFloor(owed(40, 0.5), { [big]: { [token]: 600n } })).toEqual([]);
    expect(checkVotiumFloor(owed(40, 1.5), { [big]: { [token]: 600n }, [small]: { [token]: 400n } })).toEqual([]);
  });

  it("accepts either decision within a cent of the floor", () => {
    for (const usd of [0.995, 1.005]) {
      expect(checkVotiumFloor(owed(40, usd), { [big]: { [token]: 600n } })).toEqual([]);
      expect(checkVotiumFloor(owed(40, usd), { [big]: { [token]: 600n }, [small]: { [token]: 400n } })).toEqual([]);
    }
  });

  // What a builder applying the floor a hundred times too high would produce.
  it("refuses to leave a 40 USD wallet unpaid", () => {
    expect(checkVotiumFloor(owed(40, 0.5), {})).toEqual([expect.stringContaining("unpaid at 40.00 USD")]);
  });

  it("refuses to pay a wallet clearly under the floor", () => {
    const paid = { [big]: { [token]: 600n }, [small]: { [token]: 400n } };
    expect(checkVotiumFloor(owed(40, 0.5), paid)).toEqual([expect.stringContaining("paid at 0.50 USD")]);
  });

  it("refuses a paid amount that differs from the attribution", () => {
    expect(checkVotiumFloor(owed(40, 0.5), { [big]: { [token]: 599n } })).toEqual([
      expect.stringContaining("paid amounts differ"),
    ]);
  });

  it("sums a wallet's tokens and refuses an unreadable USD value", () => {
    const other = "0x62b9c7356a2dc64a1969e19c23e4f579f9810aa7";
    const two = { [SMALL]: { [TOKEN]: { amountWei: "400", usd: 0.6 }, [other]: { amountWei: "7", usd: 0.6 } } };
    expect(checkVotiumFloor(two, { [small]: { [token]: 400n, [other]: 7n } })).toEqual([]);
    expect(checkVotiumFloor(two, {})).toEqual([expect.stringContaining("unpaid at 1.20 USD")]);
    const unreadable = { [SMALL]: { [TOKEN]: { amountWei: "400", usd: Number.NaN } } };
    expect(checkVotiumFloor(unreadable, {})).toHaveLength(1);
  });

  it("refuses a payout to a wallet with no attribution", () => {
    expect(checkVotiumFloor({}, { [small]: { [token]: 400n } })).toEqual([expect.stringContaining("without an attribution")]);
  });
});
