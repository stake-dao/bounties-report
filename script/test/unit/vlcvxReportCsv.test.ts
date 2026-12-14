import fs from "fs";
import path from "path";
import { parse } from "csv-parse/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getGaugesInfos, getTokenInfo } from "../../utils/reportUtils";

vi.mock("../../utils/getClients", () => ({
  getClient: async () => ({}),
}));

vi.mock("../../utils/reportUtils", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../utils/reportUtils")>(),
  getGaugesInfos: vi.fn(),
  getTokenInfo: vi.fn(),
}));

const gauge = "0xCFc25170633581Bf896CB6CDeE170e3E3Aa59503";
const token = "0x6FD743BB57395509F99D481B4d6E1AB8DAb04460";
const forgedGauge = "0x0e0fd7517e9b0e206e5ee8c7df7348f6f32c3caf";
const usdc = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const maliciousSymbol = `X;${token};0;\n1;OUSD+USDT;${forgedGauge};USDC;${usdc};20000000000;\n42161;FRAX+USDC;${gauge};X`;
const fields = ["PLAIN", "semi;colon", 'double"quote', "line\nfeed", "carriage\rreturn", "windows\r\nline", maliciousSymbol];

afterEach(() => vi.restoreAllMocks());

describe("vlCVX report CSV", () => {
  it.each(["symbol", "gauge name"])("keeps special characters in a %s inside one reward row", async (field) => {
    vi.resetModules();
    const bounties = fields.map((_, index) => ({
      chainId: 42161,
      gauge: `0x${(index + 1).toString(16).padStart(40, "0")}`,
      rewardToken: `0x${(index + 100).toString(16).padStart(40, "0")}`,
      amount: (500000000000000001n + BigInt(index)).toString(),
      isWrapped: false,
    }));
    vi.mocked(getGaugesInfos).mockResolvedValue(bounties.map((bounty, index) => ({
      address: bounty.gauge,
      name: field === "gauge name" ? fields[index] : "FRAX+USDC",
    })) as Awaited<ReturnType<typeof getGaugesInfos>>);
    vi.mocked(getTokenInfo).mockImplementation(async (_client, address) => ({
      symbol: field === "symbol" ? fields[bounties.findIndex((bounty) => bounty.rewardToken === address)] : "TOKEN",
      decimals: 18,
    }));

    const readFile = fs.readFileSync.bind(fs);
    vi.spyOn(fs, "readFileSync").mockImplementation(((file, ...args) => {
      const filename = String(file);
      if (filename.endsWith("/votemarket/claimed_bounties_convex.json")) return JSON.stringify({ curve: [] });
      if (filename.endsWith("/votemarket-v2/claimed_bounties_convex.json")) return JSON.stringify({ curve: bounties, fxn: bounties });
      return readFile(file, ...args);
    }) as typeof fs.readFileSync);
    vi.spyOn(fs, "mkdirSync").mockReturnValue(undefined);
    const reports = new Map<string, string>();
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, data) => {
      reports.set(path.basename(String(file)), String(data));
    });

    await import("../../vlCVX/1_report");
    await vi.waitFor(() => expect(reports.size).toBe(2));

    for (const filename of ["cvx.csv", "cvx_fxn.csv"]) {
      const csv = reports.get(filename)!;
      const records = parse(csv, { columns: true, skip_empty_lines: true, delimiter: ";" });
      expect(parse(csv, { columns: true, delimiter: ";", record_delimiter: ["\r\n", "\n", "\r"] })).toEqual(records);
      expect(records).toEqual(bounties.map((bounty, index) => ({
        ChainId: "42161",
        "Gauge Name": field === "gauge name" ? fields[index] : "FRAX+USDC",
        "Gauge Address": bounty.gauge,
        "Reward Token": field === "symbol" ? fields[index] : "TOKEN",
        "Reward Address": bounty.rewardToken,
        "Reward Amount": bounty.amount,
        "": "",
      })));
      expect(csv.split("\n")[1]).toBe(`42161;${field === "gauge name" ? "PLAIN" : "FRAX+USDC"};${bounties[0].gauge};${field === "symbol" ? "PLAIN" : "TOKEN"};${bounties[0].rewardToken};500000000000000001;`);
    }
  });
});
