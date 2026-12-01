import { afterEach, describe, expect, it, vi } from "vitest";
import { hashTypedData } from "viem";
import request from "graphql-request";
import { getScoringStrategies } from "../../utils/sdCrvAutoVote";

vi.mock("graphql-request", async (original) => ({ ...await original<object>(), default: vi.fn() }));
const strategy = { name: "delegation", network: "1", params: { symbol: "sdCRV", decimals: 18 } };

function update(settings: object, mci: number) {
  const message = {
    from: "0x0000000000000000000000000000000000000001", space: "sdcrv.eth",
    timestamp: mci, settings: JSON.stringify(settings),
  } as const;
  const domain = { name: "snapshot", version: "0.1.4" };
  const types = { Space: [
    { name: "from", type: "address" }, { name: "space", type: "string" },
    { name: "timestamp", type: "uint64" }, { name: "settings", type: "string" },
  ] } as const;
  const id = hashTypedData({ domain, types, primaryType: "Space", message: { ...message, timestamp: BigInt(mci) } });
  return { row: { mci, id, ipfs: "example" }, payload: { data: { domain, types, message } } };
}

function history(updates: ReturnType<typeof update>[]) {
  vi.mocked(request)
    .mockResolvedValueOnce({ settings: { network: "1", strategies: [strategy] }, proposal: [{ mci: 1 }], ballot: [{ mci: 50 }] })
    .mockResolvedValueOnce({ messages: updates.map(u => u.row) });
  const fetchSettings = vi.fn();
  for (const { payload } of updates) fetchSettings.mockResolvedValueOnce(Response.json(payload));
  vi.stubGlobal("fetch", fetchSettings);
  return fetchSettings;
}

afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

describe("sdCRV scoring settings between proposal and bot ballot", () => {
  it("uses the proposal strategies directly for an unchanged space", async () => {
    const fetchSettings = history([]);
    await expect(getScoringStrategies("proposal", "vote")).resolves.toEqual([strategy]);
    expect(fetchSettings).not.toHaveBeenCalled();
  });

  it("accepts a signed cosmetic change, including reordered JSON object keys", async () => {
    history([update({ name: "New name", network: "1", strategies: [
      { ...strategy, params: { decimals: 18, symbol: "sdCRV" } },
    ] }, 3)]);
    await expect(getScoringStrategies("proposal", "vote")).resolves.toEqual([strategy]);
  });

  it("rejects a scoring change even when a later message restores the original settings", async () => {
    history([
      update({ network: "1", strategies: [{ ...strategy, params: { decimals: 6 } }] }, 3),
      update({ network: "1", strategies: [strategy] }, 4),
    ]);
    await expect(getScoringStrategies("proposal", "vote")).rejects.toThrow("scoring strategies changed");
  });

  it("rejects a gateway payload that does not match the recorded settings message id", async () => {
    const altered = update({ network: "1", strategies: [strategy] }, 3);
    altered.payload.data.message = { ...altered.payload.data.message, settings: "{}" };
    history([altered]);
    await expect(getScoringStrategies("proposal", "vote")).rejects.toThrow("Unverified");
  });
});
