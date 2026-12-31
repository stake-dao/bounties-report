import { afterEach, expect, it, vi } from "vitest";
import { BigNumber } from "ethers";
import { SD_CRV, SDCRV_SPACE, SDFXS_SPACE, WEEK } from "../../utils/constants";

const mocks = vi.hoisted(() => ({ write: vi.fn(), previous: [] as unknown[], carried: 0 }));

vi.mock("fs", async (original) => ({
  ...await original<object>(),
  existsSync: () => false,
  writeFileSync: mocks.write,
}));
vi.mock("axios", () => ({
  default: {
    get: async (url: string) => ({
      data: url.includes("delegationsAPRs") ? { "sdfxs.eth": 12 } : url.endsWith("/merkle.json") ? mocks.previous : [],
    }),
  },
}));
vi.mock("../../utils/snapshot", () => ({
  fetchLastProposalsIds: async () => ({ "sdcrv.eth": "proposal" }),
}));
vi.mock("../../utils/envioClient", () => ({
  fetchGlobalTotalVp: async () => { throw new Error("GraphQL HTTP 502 Bad Gateway"); },
}));
vi.mock("../../utils/utils", () => ({
  checkSpace: () => {},
  extractCSV: async (_period: number, space: string) =>
    space === "sdcrv.eth" ? { gauge: 73 } : undefined,
  getAllAccountClaimedSinceLastFreeze: async () => ({ "0x00000000000000000000000000000000000000b2": true }),
  extractAllRawTokenCSVs: async () => [{
    space: "sdcrv.eth",
    token: "0x1111111111111111111111111111111111111111",
    symbol: "CRV",
    gauge: "gauge",
    amount: 29,
  }],
}));
vi.mock("../../utils/merkle/createMultiMerkle", () => ({
  createMultiMerkle: async (
    _ids: string[], _space: string, _last: unknown, csv: Record<string, number>,
    _cake: unknown, _additional: unknown, token?: string,
  ) => ({
    apr: 7,
    logs: [],
    merkle: {
      symbol: "sdCRV",
      address: token ?? SD_CRV,
      chainId: 1,
      merkleContract: "0x03e34b085c52985f6a5d27243f20c84bddc01db4",
      total: BigNumber.from(csv.gauge + (token ? 0 : mocks.carried)).mul(BigNumber.from(10).pow(18)),
      root: "0x" + "11".repeat(32),
      merkle: {},
    },
  }),
}));
vi.mock("../../utils/getClients", () => ({
  getClient: async () => ({
    readContract: async ({ functionName }: { functionName: string }) =>
      functionName === "balanceOf" ? 1000n * 10n ** 18n : "0x" + "00".repeat(32),
  }),
}));

import { main } from "../../sdTkns/generateMerkle";

afterEach(() => {
  mocks.write.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("generates sdToken and raw-token distributions while sdFXS Envio is unavailable", async () => {
  vi.stubGlobal("fetch", async () => { throw new Error("Unexpected network request"); });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);

  await main();

  const period = Math.floor(Date.now() / 1000 / WEEK) * WEEK;
  const writes = new Map(mocks.write.mock.calls.map(([file, data]) => [file, JSON.parse(data)]));
  expect(writes.get(`./bounties-reports/${period}/merkle.json`)).toMatchObject([
    { symbol: "sdCRV", address: SD_CRV, total: { hex: BigNumber.from(73).mul(BigNumber.from(10).pow(18)).toHexString() } },
    { symbol: "CRV", address: "0x1111111111111111111111111111111111111111", total: { hex: BigNumber.from(29).mul(BigNumber.from(10).pow(18)).toHexString() } },
  ]);
  expect(writes.get(`./bounties-reports/${period}/delegationsAPRs.json`)).toMatchObject({
    [SDCRV_SPACE]: 7,
    [SDFXS_SPACE]: 12,
  });
});

it.each([
  ["matches the reported rewards", 10, 0],
  ["omits the unclaimed rewards of the previous list", 0, 10],
])("measures the distribution surplus against the previous list when the new one %s", async (_name, carried, surplus) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const amount = (value: number) => ({ amount: BigNumber.from(value).mul(BigNumber.from(10).pow(18)).toJSON() });
  mocks.previous = [{
    symbol: "sdCRV", address: SD_CRV, chainId: 1,
    merkle: {
      "0x00000000000000000000000000000000000000A1": amount(10),
      "0x00000000000000000000000000000000000000B2": amount(5),
    },
  }];
  mocks.carried = carried;
  process.argv.push("--log");
  try {
    await main();
  } finally {
    process.argv.pop();
  }

  const log = mocks.write.mock.calls.find(([file]) => String(file).endsWith("log.json"))!;
  expect(JSON.parse(log[1]).DistributionSurplus.sdCRV).toBe(surplus);
});
