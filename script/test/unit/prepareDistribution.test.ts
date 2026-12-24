import { describe, expect, it } from "vitest";
import { buildDistribution } from "../../sdTkns/prepareDistribution";
import { checkV7, ethereumTargets } from "../../sdTkns/verify/checkBeforeSetRoots";
import type { PublicClient } from "viem";

const sdCRV = "0xD1b5651E55D4CeeD36251c61c50C889B36F6abB5";
const sdFXN = "0xe19d1c837b8a1c83a56cd9165b2c0256d39653ad";
const root = `0x${"11".repeat(32)}`;
const period = 1788393600;
const log = {
  period, postFreeze: true,
  DistributionSurplus: { sdCRV: 0 },
  Transactions: [{ network: "ethereum", tokenAddressesToFreeze: [sdCRV], newMerkleRoots: [root] }],
};
const merkle = [{ symbol: "sdCRV", chainId: 1, address: sdCRV, root, total: "100", merkle: { [sdCRV]: { amount: "100" } }, merkleContract: "0x03E34b085C52985F6a5D27243F20C84bDdc01Db4" }];

describe("guard distribution artifact", () => {
  it.each(["check", "post-freeze"] as const)("blocks surplus before export at %s", (stage) => {
    expect(() => buildDistribution(
      { ...log, postFreeze: stage === "post-freeze", DistributionSurplus: { sdCRV: 2399.160770 } },
      merkle, period, stage, new Map([[sdCRV.toLowerCase(), [60n, 50n]]]),
    )).toThrow(/DistributionSurplus.sdCRV.*exceeds 1.0/);
  });

  it.each([undefined, {}, { sdCRV: NaN }])("blocks missing or invalid surplus evidence: %s", (surplus) => {
    expect(() => buildDistribution(
      { ...log, postFreeze: false, DistributionSurplus: surplus },
      merkle, period, "check", new Map([[sdCRV.toLowerCase(), [60n, 50n]]]),
    )).toThrow(/DistributionSurplus/);
  });

  it("uses integer liabilities and caps the exact shortfall", () => {
    const result = buildDistribution(log, merkle, period, "post-freeze", new Map([[sdCRV.toLowerCase(), [60n, 50n]]]));
    expect(result.tokens[0]).toEqual({ address: sdCRV.toLowerCase(), root, total: "100", maxFunding: "40" });
    expect(result.verified).toBe(true);
  });

  it("rejects stale and pre-freeze logs for submission", () => {
    expect(() => buildDistribution({ ...log, period: period - 604800 }, merkle, period, "post-freeze", new Map())).toThrow();
    expect(() => buildDistribution({ ...log, postFreeze: false }, merkle, period, "post-freeze", new Map())).toThrow();
  });

  it("rejects underfunding and foreign distributors", () => {
    expect(() => buildDistribution(log, merkle, period, "post-freeze", new Map([[sdCRV.toLowerCase(), [60n, 30n]]]))).toThrow(/fund/);
    expect(() => buildDistribution(log, [{ ...merkle[0], merkleContract: sdCRV }], period, "post-freeze", new Map())).toThrow(/distributor/);
  });

  it("rejects unknown tokens and duplicate targets", () => {
    const tx = log.Transactions[0];
    expect(() => buildDistribution({ ...log, Transactions: [{ ...tx, tokenAddressesToFreeze: ["0x0000000000000000000000000000000000000001"] }] }, merkle, period, "post-freeze", new Map())).toThrow();
    expect(() => buildDistribution({ ...log, Transactions: [{ ...tx, tokenAddressesToFreeze: [sdCRV, sdCRV], newMerkleRoots: [root, root] }] }, merkle, period, "post-freeze", new Map())).toThrow(/duplicate/);
  });

  it("rejects an understated liability even when the declared total is funded", () => {
    expect(() => buildDistribution(log, [{ ...merkle[0], total: "99" }], period, "post-freeze", new Map([[sdCRV.toLowerCase(), [100n, 0n]]]))).toThrow(/liability/);
  });
});

describe("atomic sdToken distribution", () => {
  const week = Math.floor(Date.now() / 604800000) * 604800;
  const fxnRoot = `0x${"22".repeat(32)}`;
  const live = {
    period: week, postFreeze: false, DistributionSurplus: { sdCRV: 0, sdFXN: 0 },
    Transactions: [{ network: "ethereum", tokenAddressesToFreeze: [sdCRV, sdFXN], newMerkleRoots: [root, fxnRoot] }],
  };
  const trees = [...merkle, { ...merkle[0], symbol: "sdFXN", address: sdFXN, root: fxnRoot }];
  const parents = trees.map((entry, i) => ({ ...entry, root: `0x${String(i + 3).repeat(64)}` }));
  const balances = new Map<string, [bigint, bigint]>([[sdCRV.toLowerCase(), [60n, 40n]], [sdFXN, [101n, 0n]]]);

  it("exports both verified liabilities without freezing or sweeping spare funds", () => {
    const result = buildDistribution(live, trees, week, "atomic", balances);
    expect(result).toMatchObject({ postFreeze: false, verified: true, tokens: [{ maxFunding: "40" }, { maxFunding: "0" }] });
    expect(buildDistribution(live, trees, week, "check", balances).verified).toBe(false);
    expect(() => buildDistribution({ ...log, postFreeze: false }, merkle, period, "atomic", balances)).toThrow(/both sdTokens/);
    expect(() => buildDistribution({ ...live, postFreeze: true }, trees, week, "atomic", balances)).toThrow(/stage/);
  });

  it("requires the actual live parent of each token, never a frozen, replaced or already applied root", async () => {
    const check = (second: string) => {
      const client = { readContract: async ({ args }: { args: string[] }) => args[0] === sdFXN ? second : parents[0].root };
      return checkV7(Promise.resolve(client as unknown as PublicClient), live, trees, ethereumTargets(live), parents);
    };
    await expect(check(parents[1].root)).resolves.toMatchObject({ ok: true });
    for (const wrong of [fxnRoot, parents[0].root, `0x${"00".repeat(32)}`]) {
      await expect(check(wrong)).rejects.toThrow(/live root/);
    }
  });
});
