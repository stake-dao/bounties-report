import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchVotiumPrices } from "../../vlCVX/claims/votiumVerification";

const CRV = "0xd533a949740bb3306d119cc777fa900ba034cd52";
const FXN = "0x365accfca291e7d3914637abf1f7635db165bb09";
const CRV_KEY = `ethereum:${CRV}`;
const FXN_KEY = `ethereum:${FXN}`;
const PERIOD = 1_796_860_800;
const CUTOFF = Date.parse('2026-12-09T10:00:00Z') / 1000;
const FETCHED_AT = CUTOFF + 5 * 3600;
const QUOTED_AT = CUTOFF - 920;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Votium generation price evidence", () => {
  it("uses the historical series and archives each observation's timestamp and exact allocation price", async () => {
    vi.spyOn(Date, "now").mockReturnValue(FETCHED_AT * 1000 + 123);
    const fetch = vi.fn().mockResolvedValue(Response.json({ coins: {
      [CRV_KEY]: { price: 1.000001, timestamp: QUOTED_AT },
      [FXN_KEY]: { price: 2.1234567, timestamp: QUOTED_AT + 40 },
    } }));
    vi.stubGlobal("fetch", fetch);

    await expect(fetchVotiumPrices([CRV, FXN], PERIOD)).resolves.toEqual({
      [CRV]: {
        price: "1.000001", priceMicros: "1000000", source: "defillama",
        fetchedAt: FETCHED_AT, timestamp: QUOTED_AT,
      },
      [FXN]: {
        price: "2.1234567", priceMicros: "2123456", source: "defillama",
        fetchedAt: FETCHED_AT, timestamp: QUOTED_AT + 40,
      },
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `https://coins.llama.fi/prices/historical/${CUTOFF - 900}/${CRV_KEY},${FXN_KEY}?searchWidth=4h`,
    ]);
  });

  it("cannot choose a price before the Wednesday cutoff", async () => {
    vi.spyOn(Date, "now").mockReturnValue(CUTOFF * 1000 - 1);
    await expect(fetchVotiumPrices([CRV], PERIOD)).rejects.toThrow("cutoff");
  });

  it.each([
    ["missing", undefined],
    ["zero", { price: 0, timestamp: QUOTED_AT }],
    ["sub-micro", { price: 0.0000009, timestamp: QUOTED_AT }],
    ["stale", { price: 1.5, timestamp: CUTOFF - 14_401 }],
    ["future", { price: 1.5, timestamp: CUTOFF + 1 }],
  ])("rejects a %s quote without substituting a live price", async (label, quote) => {
    vi.spyOn(Date, "now").mockReturnValue(FETCHED_AT * 1000);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ coins: { [CRV_KEY]: quote } }));
    vi.stubGlobal("fetch", fetch);
    await expect(fetchVotiumPrices([CRV], PERIOD)).rejects.toThrow(`Missing or invalid historical Votium price for ${CRV}`);
    const urls = fetch.mock.calls.map(([url]) => String(url));
    expect(urls.every(url => url.startsWith("https://coins.llama.fi/prices/historical/"))).toBe(true);
    const expected = [`https://coins.llama.fi/prices/historical/${CUTOFF - 900}/${CRV_KEY}?searchWidth=4h`];
    if (label === "missing" || label === "stale" || label === "future") {
      expected.push(`https://coins.llama.fi/prices/historical/${CUTOFF - 7200}/${CRV_KEY}?searchWidth=2h`);
    }
    expect(urls).toEqual(expected);
  });

  it.each([CUTOFF - 14_400, CUTOFF])("recovers only the missing price and records its observation at %s", async timestamp => {
    vi.spyOn(Date, "now").mockReturnValue(FETCHED_AT * 1000);
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ coins: { [CRV_KEY]: { price: 3, timestamp: QUOTED_AT } } }))
      .mockResolvedValueOnce(Response.json({ coins: {
        [CRV_KEY]: { price: 99, timestamp }, [FXN_KEY]: { price: 2.5, timestamp },
      } }));
    vi.stubGlobal("fetch", fetch);
    const prices = await fetchVotiumPrices([CRV, FXN], PERIOD);
    expect(prices[CRV]).toMatchObject({ priceMicros: "3000000", timestamp: QUOTED_AT });
    expect(prices[FXN]).toMatchObject({ priceMicros: "2500000", timestamp });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `https://coins.llama.fi/prices/historical/${CUTOFF - 900}/${CRV_KEY},${FXN_KEY}?searchWidth=4h`,
      `https://coins.llama.fi/prices/historical/${CUTOFF - 7200}/${FXN_KEY}?searchWidth=2h`,
    ]);
  });
});
