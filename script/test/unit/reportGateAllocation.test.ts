import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { parseUnits } from "viem";
import { runR1, runR2, runR4, runR5, wethResidual, formatReportGateMessages } from "../../sdTkns/verify/reportGate";
import { checkSdAttribution } from "../../sdTkns/verify/reconstructSdMerkle";

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    existsSync: (file: any) => files.has(String(file)) || original.existsSync(file),
    readFileSync: (file: any, ...args: any[]) => files.get(String(file)) ?? original.readFileSync(file, ...args),
  };
});
vi.mock("../../utils/tokenService", () => ({
  tokenService: {
    getTokenByAddress: async (address: string, chainId: string) =>
      chainId === "1" && address === "0x501ebf66d76a96d4fb26ccead42957653e16b8b8" ? { symbol: "USDC", decimals: 6 } : undefined,
  },
}));
afterEach(() => files.clear());

const PERIOD = 1789603200;
const CSV = `bounties-reports/${PERIOD}/curve.csv`;
const ATTR = `bounties-reports/${PERIOD}/curve-attribution.json`;
const sixDecimals = new Set([
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "0xdac17f958d2ee523a2206206994597c13d831ec7",
  "0x501ebf66d76a96d4fb26ccead42957653e16b8b8", "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
]);
const attr = () => JSON.parse(readFileSync(ATTR, "utf8"));
const client = {
  readContract: async ({ address }: any) => sixDecimals.has(address.toLowerCase()) ? 6 : 18,
  getBlockNumber: async () => 3n,
  getBlock: async ({ blockNumber }: any) => ({ timestamp: [0n, BigInt(PERIOD), BigInt(PERIOD + 604799), BigInt(PERIOD + 604800)][Number(blockNumber)] }),
  request: async () => attr().txs.map((tx: any, i: number) => ({
    data: `0x${parseUnits(tx.sdIn.toFixed(18), 18).toString(16)}`, transactionHash: tx.tx, logIndex: `0x${i.toString(16)}`,
  })),
};

function changeRows(change: (rows: string[][]) => void) {
  const rows = readFileSync(CSV, "utf8").trimEnd().split("\n").map((line) => line.split(";"));
  change(rows);
  files.set(CSV, rows.map((row) => row.join(";")).join("\n") + "\n");
}

describe("Report allocation gates", () => {
  it("keeps valid high volume advisory and compares tokens separately", () => {
    const result = runR1(PERIOD, ["curve"]);
    expect(result.ok).toBe(true);
    expect(result.advisories?.length).toBeGreaterThan(0);
  });

  it("accepts this week's actual allocations, including favorable swaps", async () => {
    expect((await runR2(PERIOD, ["curve"], client as any)).ok).toBe(true);
    expect(runR4(PERIOD, ["curve"]).ok).toBe(true);
    expect((await checkSdAttribution(PERIOD, client as any, ["curve"])).ok).toBe(true);
  });

  it("keeps two Fraxtal gauges with the same truncated name separate, even if a report drops one", async () => {
    const period = 604800;
    const direct = "0x48100238c4a3cf44cfbf6c7693ed5c216881face";
    const root = "0xe1bdb9973080741e864eb2483abcc86925f97356";
    const child = "0x7506a3e213c362b9e21895c2bd930df454d46573";
    const token = "0x04acaf8d2865c0714f79da09645c13fd2888977f";
    const roots = { curve: new Map([[root, child]]) };
    const dir = `bounties-reports/${period}`;
    const name = "fraxtal-frxUSD+FXB202…";
    files.set(`weekly-bounties/${period}/votemarket/claimed_bounties.json`, "{}");
    files.set(`weekly-bounties/${period}/votemarket-v2/claimed_bounties.json`, JSON.stringify({ curve: [
      { gauge: direct, rewardToken: token, amount: parseUnits("3", 18).toString() },
      { gauge: root, rewardToken: token, amount: parseUnits("1", 18).toString() },
    ] }));
    files.set(`${dir}/cvx.csv`, `Gauge Name;Gauge Address\n${name};${direct}\n${name};${root}`);
    files.set(`${dir}/curve-attribution.json`, JSON.stringify({
      protocol: "curve", period, totals: { sdInTotal: 8 }, perToken: { [token]: { sd: 8 } },
      txs: [{ tx: `0x${"a".repeat(64)}`, sdIn: 8, tokenSd: { [token]: 8 } }],
    }));
    const header = readFileSync(CSV, "utf8").split("\n")[0];
    const verify = async (rows: string[]) => {
      files.set(`${dir}/curve.csv`, [header, ...rows].join("\n"));
      const amounts = await runR2(period, ["curve"], client as any, undefined, undefined, roots);
      const weights = runR4(period, ["curve"], undefined, undefined, roots);
      return [amounts.ok, weights.ok];
    };
    const rows = [`${name};${direct};WFRAX;${token};3;6;75`, `${name};${child};WFRAX;${token};1;2;25`];
    expect(await verify(rows)).toEqual([true, true]);
    expect(await verify(rows.reverse())).toEqual([true, true]);
    expect(await verify([`${name};${direct};WFRAX;${token};3;2;25`, `${name};${child};WFRAX;${token};1;6;75`])).toEqual([true, false]);
    files.set(`${dir}/curve.csv`, `${header}\n${name};${child};WFRAX;${token};4;8;100`);
    expect((await runR2(period, ["curve"], client as any, undefined, undefined, roots)).ok).toBe(false);
    expect((await runR2(period, ["curve"], client as any)).ok).toBe(false);
  });

  it("rejects changed source amounts even when gauge/token keys remain", async () => {
    changeRows((rows) => { rows[1][5] = "0.000000"; rows[1][4] = "0.000000"; });
    expect((await runR2(PERIOD, ["curve"], client as any)).ok).toBe(false);
  });

  it("rejects moving a gauge budget to another token while preserving the total", () => {
    changeRows((rows) => {
      rows[2][5] = (Number(rows[1][5]) + Number(rows[2][5])).toFixed(6);
      rows[1][5] = "0.000000";
    });
    expect(runR4(PERIOD, ["curve"]).ok).toBe(false);
  });

  it("rejects shifting rewards between gauges of the same token", () => {
    changeRows((rows) => {
      rows[1][5] = (Number(rows[1][5]) - 100).toFixed(6);
      rows[5][5] = (Number(rows[5][5]) + 100).toFixed(6);
    });
    expect(runR4(PERIOD, ["curve"]).ok).toBe(false);
  });

  it("rejects a fabricated printed share percentage", () => {
    changeRows((rows) => { rows[1][6] = "99.99"; });
    expect(runR4(PERIOD, ["curve"]).ok).toBe(false);
  });

  it("rejects a sidecar that duplicates a conversion", () => {
    const data = attr(); data.txs.push(data.txs[0]); files.set(ATTR, JSON.stringify(data));
    expect(runR4(PERIOD, ["curve"]).ok).toBe(false);
  });

  it("rejects conversion allocations that do not follow their WETH input weights", () => {
    const data = attr();
    const tx = data.txs.find((entry: any) => Object.keys(entry.tokenWeth).length > 0);
    tx.tokenWeth[Object.keys(tx.tokenWeth)[0]] *= 2;
    files.set(ATTR, JSON.stringify(data));
    expect(runR4(PERIOD, ["curve"]).ok).toBe(false);
  });

  it("checks FXN token budgets against confirmed native proceeds, even when every report total agrees", () => {
    const native = "0x365accfca291e7d3914637abf1f7635db165bb09";
    const sell = "0x5de8ab7e27f6e7a1fff3e5b337584aa43961beef";
    const proof = {
      protocol: "fxn", expected: {},
      nativeFunded: parseUnits("80", 18).toString(), sdDelivered: parseUnits("120", 18).toString(),
      transactions: [{ swaps: [{ sellToken: sell, amountOut: parseUnits("20", 18).toString() }] }],
    } as any;
    for (const source of ["votemarket", "votemarket-v2", "warden", "hiddenhand"]) {
      files.set(`weekly-bounties/${PERIOD}/${source}/claimed_bounties.json`, JSON.stringify({ fxn: source === "votemarket" ? {
        a: { gauge: "0x01", rewardToken: native, amount: parseUnits("80", 18).toString() },
        b: { gauge: "0x02", rewardToken: sell, amount: parseUnits("1000", 18).toString() },
      } : {} }));
    }
    const report = (nativeSd: number, sellSd: number) => {
      files.set(`bounties-reports/${PERIOD}/fxn.csv`, [
        readFileSync(CSV, "utf8").split("\n")[0],
        `Native;0x01;FXN;${native};80;${nativeSd};${(nativeSd / 1.2).toFixed(2)}`,
        `Sell;0x02;SDEX;${sell};1000;${sellSd};${(sellSd / 1.2).toFixed(2)}`,
      ].join("\n"));
      files.set(`bounties-reports/${PERIOD}/fxn-attribution.json`, JSON.stringify({
        protocol: "fxn", period: PERIOD, totals: { sdInTotal: 120 },
        perToken: { [native]: { sd: nativeSd }, [sell]: { sd: sellSd } },
        txs: [{ tx: `0x${"1".repeat(64)}`, sdIn: 120, tokenSd: { [native]: nativeSd, [sell]: sellSd } }],
      }));
    };
    report(96, 24);
    expect(runR4(PERIOD, ["fxn"], proof).ok).toBe(true);
    report(60, 60);
    expect(runR4(PERIOD, ["fxn"]).ok).toBe(true);
    const result = runR4(PERIOD, ["fxn"], proof);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("confirmed FXN proceeds");
  });

  it("credits sdCRV pulled from the votemarket recipient to the sd claims, not to the converted proceeds", () => {
    const native = "0xd533a949740bb3306d119cc777fa900ba034cd52";
    const sd = "0xd1b5651e55d4ceed36251c61c50c889b36f6abb5";
    const sell = "0x5de8ab7e27f6e7a1fff3e5b337584aa43961beef";
    const proof = {
      protocol: "curve", expected: { [sd]: parseUnits("10", 18).toString() },
      nativeFunded: parseUnits("80", 18).toString(), sdDelivered: parseUnits("130", 18).toString(), sdPulled: parseUnits("10", 18).toString(),
      transactions: [{ swaps: [{ sellToken: sell, amountOut: parseUnits("20", 18).toString() }] }],
    } as any;
    for (const source of ["votemarket", "votemarket-v2", "warden", "hiddenhand"]) {
      files.set(`weekly-bounties/${PERIOD}/${source}/claimed_bounties.json`, JSON.stringify({ curve: source === "votemarket" ? {
        a: { gauge: "0x01", rewardToken: native, amount: parseUnits("80", 18).toString() },
        b: { gauge: "0x02", rewardToken: sell, amount: parseUnits("1000", 18).toString() },
        c: { gauge: "0x03", rewardToken: sd, amount: parseUnits("10", 18).toString() },
      } : {} }));
    }
    const report = (sdBudget: Record<string, number>) => {
      const total = Object.values(sdBudget).reduce((sum, value) => sum + value, 0);
      files.set(CSV, [
        readFileSync(CSV, "utf8").split("\n")[0],
        `Native;0x01;CRV;${native};80;${sdBudget[native] ?? 0};${((sdBudget[native] ?? 0) / total * 100).toFixed(2)}`,
        `Sell;0x02;SDEX;${sell};1000;${sdBudget[sell] ?? 0};${((sdBudget[sell] ?? 0) / total * 100).toFixed(2)}`,
        `Pulled;0x03;sdCRV;${sd};10;10;${(10 / total * 100).toFixed(2)}`,
      ].join("\n"));
      files.set(ATTR, JSON.stringify({
        protocol: "curve", period: PERIOD, totals: { sdInTotal: 130 },
        perToken: Object.fromEntries(Object.entries(sdBudget).map(([token, value]) => [token, { sd: value }])),
        txs: [{ tx: `0x${"1".repeat(64)}`, sdIn: 130, tokenSd: sdBudget }],
      }));
    };
    // 120 converted split 80:20 over native proceeds, 10 pulled to the sd claim.
    report({ [native]: 96, [sell]: 24, [sd]: 10 });
    expect(runR4(PERIOD, ["curve"], proof).ok).toBe(true);
    // The pulled sd spread over the proceeds instead: budgets no longer match.
    report({ [native]: 104, [sell]: 26 });
    expect(runR4(PERIOD, ["curve"], proof).ok).toBe(false);
    // 25 pulled for 10 claimed: the claim keeps 10 and the proceeds share the rest.
    const above = { ...proof, sdPulled: parseUnits("25", 18).toString() };
    report({ [native]: 96, [sell]: 24, [sd]: 10 });
    expect(runR4(PERIOD, ["curve"], above).ok).toBe(true);
    // 4 pulled for 10 claimed: the claim gets what was pulled.
    expect(runR4(PERIOD, ["curve"], { ...proof, sdPulled: parseUnits("4", 18).toString() }).ok).toBe(false);
  });

  it("requires our own deliveries to be attributed and leaves other transfers out", async () => {
    const own = await client.request();
    const extra = (data: string) => ({ data, transactionHash: `0x${"e".repeat(64)}`, logIndex: "0xff" });
    const check = (fromVault: unknown[], all: unknown[]) => checkSdAttribution(PERIOD, {
      ...client, request: async ({ params }: any) => params[0].topics[1] ? fromVault : all,
    } as any, ["curve"]);
    expect((await check(own, [...own, extra("0x5")])).ok).toBe(true);
    expect((await check([...own, extra("0x0")], [...own, extra("0x0")])).ok).toBe(true);
    await expect(check([...own, extra("0x5")], [...own, extra("0x5")])).rejects.toThrow(/missing from attribution/);
    // An attributed transfer still counts when another account delivered it.
    expect((await check(own.slice(1), own)).ok).toBe(true);
  });

  it("lets a claim the completion carried over in full have no report row", async () => {
    const rows = readFileSync(CSV, "utf8").trimEnd().split("\n").map((line) => line.split(";"));
    const token = rows[1][3].toLowerCase();
    changeRows((all) => { all.splice(1, all.length - 1, ...all.slice(1).filter((row) => row[3].toLowerCase() !== token)); });
    expect((await runR2(PERIOD, ["curve"], client as any)).ok).toBe(false);
    const proof = { expected: { [token]: "1" }, remaining: { [token]: "1" }, remainingReasons: { [token]: "dust" } } as any;
    expect((await runR2(PERIOD, ["curve"], client as any, proof)).ok).toBe(true);
    const partial = { ...proof, expected: { [token]: "2" } };
    expect((await runR2(PERIOD, ["curve"], client as any, partial)).ok).toBe(false);
  });

  it("rejects a 100 sdCRV shortfall instead of allowing 0.1%", async () => {
    changeRows((rows) => { rows[1][5] = (Number(rows[1][5]) - 100).toFixed(6); });
    await expect(checkSdAttribution(PERIOD, client as any, ["curve"])).rejects.toThrow(/CSV/);
  });

  it("rejects malformed and negative report amounts", () => {
    changeRows((rows) => { rows[1][5] = "-1"; });
    expect(() => runR4(PERIOD, ["curve"])).toThrow(/amount/i);
  });

  it("never uses cleanup to erase negative WETH residuals", () => {
    expect(wethResidual({
      totals: { sdInTotal: 0, sdAssigned: 0, wethInTotal: 1, wethOutTotal: 2 },
      cleanupTransactions: [{ residualWethConsumed: { token: 1 } }],
    })).toBeLessThanOrEqual(-1);
  });

  it("rejects WETH totals that preserve the residual but differ from the ledger", async () => {
    const data = attr(); data.totals.wethInTotal += 1; data.totals.wethOutTotal += 1;
    files.set(ATTR, JSON.stringify(data));
    expect((await runR5(PERIOD, ["curve"], 3000)).ok).toBe(false);
  });

  it("rejects substituted transaction identities even when the grand total agrees", async () => {
    const data = attr();
    const logs = await client.request();
    data.txs[0].tx = `0x${"f".repeat(64)}`;
    files.set(ATTR, JSON.stringify(data));
    await expect(checkSdAttribution(PERIOD, { ...client, request: async () => logs } as any, ["curve"])).rejects.toThrow(/transfer/);
  });

  it("escapes report notifications and keeps each message within Telegram's limit", async () => {
    const messages = await formatReportGateMessages(PERIOD, ["curve"], [
      { id: "R5", name: "WETH ledger", ok: true, detail: "residual (<$50) & checked" },
      { id: "R1", name: "Sources", ok: true, detail: "complete", warnings: ["<large & unusual>".repeat(1000)] },
    ]);
    expect(messages.join("\n")).toContain("&lt;$50");
    expect(messages.join("\n")).not.toContain("<$50");
    expect(messages.join("\n")).toContain("2/2 PASS");
    expect(messages.every((message) => message.length <= 4000)).toBe(true);
  });

  it("resolves wrapped advisories on mainnet and lists new and absent tokens", async () => {
    const usdc = "0x501ebf66d76a96d4fb26ccead42957653e16b8b8";
    const [message] = await formatReportGateMessages(PERIOD, ["curve", "fxn"], [{
      id: "R1", name: "Source completeness", ok: false, detail: "fxn/votemarket_v2: weekly claims file missing", advisories: [
        { protocol: "curve", source: "votemarket_v2", chainId: 42161, token: usdc, wrapped: true, amount: 1861575543n, median: 748838347n },
        { protocol: "curve", source: "votemarket_v2", chainId: 42161, token: usdc, wrapped: true, amount: 0n, median: 748838347n },
        { protocol: "fxn", source: "votemarket_v2", chainId: 42161, token: usdc, wrapped: false, amount: 5n * 10n ** 18n, median: 0n },
      ],
    }]);
    expect(message).toContain("❌ R1 Source completeness — fxn/votemarket_v2: weekly claims file missing");
    expect(message).toContain("<b>0/1 FAIL</b>");
    expect(message).toContain("<pre>curve · votemarket_v2 · arbitrum\n  USDC           1,861.58   2.49× (748.84)\n  absent: USDC</pre>");
    expect(message).toContain(`<pre>fxn · votemarket_v2 · arbitrum\n  ${usdc}              5   new</pre>`);
  });
});
