import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  checkV5,
  findClaimAwareContinuityViolations,
  nonzeroReportedSymbols,
} from "../../sdTkns/verify/checkBeforeSetRoots";

const HOLDER = "0x66bb7c182672a4b4a1c5891b9fd708b241ef3622";
const PREVIOUS_SDCRV = 618_045_487_474_645_028_669n;
const CURRENT_SDCRV = 40_182_198_944_401_257_279n;

describe("claim-aware V3 continuity", () => {
  it("passes when claims cover a decreased unclaimed balance", () => {
    const violations = findClaimAwareContinuityViolations(
      new Map([[HOLDER, PREVIOUS_SDCRV]]),
      new Map([[HOLDER, CURRENT_SDCRV]]),
      new Map([[HOLDER, PREVIOUS_SDCRV]]),
    );

    expect(violations).toEqual([]);
  });

  it("fails when claims do not cover a decreased unclaimed balance", () => {
    const violations = findClaimAwareContinuityViolations(
      new Map([[HOLDER, 100n]]),
      new Map([[HOLDER, 40n]]),
      new Map([[HOLDER, 59n]]),
    );

    expect(violations).toEqual([
      {
        holder: HOLDER,
        previous: 100n,
        current: 40n,
        claimedSince: 59n,
      },
    ]);
  });

  it("passes when a disappeared holder fully claimed the previous amount", () => {
    const violations = findClaimAwareContinuityViolations(
      new Map([[HOLDER, 100n]]),
      new Map(),
      new Map([[HOLDER, 100n]]),
    );

    expect(violations).toEqual([]);
  });
});

describe("V8 TotalReported scope", () => {
  it("ignores folded RawToken_ entries", () => {
    expect(
      nonzeroReportedSymbols({
        sdCRV: 100,
        sdFXN: 0,
        RawToken_curve_CRV: 25,
      }),
    ).toEqual(["sdCRV"]);
  });
});

describe("V5 funding", () => {
  const period = 1798070400;
  const token = "0xd1b5651e55d4ceed36251c61c50c889b36f6abb5";
  const previousRoot = (JSON.parse(readFileSync(`bounties-reports/${period - 604800}/merkle.json`, "utf8")) as Array<{ address: string; root: string }>)
    .find((entry) => entry.address.toLowerCase() === token)!.root;
  const zeroRoot = `0x${"00".repeat(32)}`;
  // A distributor without a cached claim window, so the mocked chain stays short.
  const tree = [{ symbol: "sdCRV", chainId: 1, address: token, total: "1000000", merkleContract: `0x${"01".repeat(20)}` }];
  const check = (balance: bigint, roots = [previousRoot, zeroRoot]) => checkV5(period, Promise.resolve({
    getBlockNumber: async () => 100n,
    request: async () => roots.map((root) => ({ data: "0x", topics: ["0x", "0x", root] })),
    readContract: async ({ args }: { args: [string] }) => args[0] === tree[0].merkleContract ? balance : 400_000n,
  } as any), tree, { tokens: [token], roots: [] });

  it("accepts balances above the tree and rejects a shortage beyond 0.01%", async () => {
    expect((await check(600_000n)).ok).toBe(true);
    expect((await check(900_000n)).ok).toBe(true);
    expect((await check(599_900n)).ok).toBe(true);
    await expect(check(599_899n)).rejects.toThrow(/shortage/);
  });

  it("rejects a previous list that is not the last claimable root", async () => {
    await expect(check(600_000n, [previousRoot, `0x${"22".repeat(32)}`, zeroRoot])).rejects.toThrow(/last claimable root/);
    await expect(check(600_000n, [zeroRoot])).rejects.toThrow(/last claimable root/);
  });
});
