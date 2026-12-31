import { afterEach, describe, it, expect, vi } from "vitest";
import { concatHex, getEventSelector, pad, toHex, zeroAddress, zeroHash, type TransactionReceipt, type Hex } from "viem";
import { ALL_MIGHT_V2, CRVUSD, SCRVUSD, SWAP_EXECUTOR, VLCVX_DELEGATORS_MERKLE, VLCVX_RECIPIENT, VOTIUM_FORWARDER } from "../../utils/constants";
import {
  proceedsWeights,
  delegatorPrices,
  readProceeds,
  unsoldTokens,
  unsoldVotium,
  usdToPico,
} from "../../vlCVX/3_merkles/forwarderProceedsSplit";
import { splitAmountByWeights } from "../../vlCVX/2_repartition/delegators";

const CRV = "0xd533a949740bb3306d119cc777fa900ba034cd52";
const USG = "0xb1c2db5d6ca03fce73dbd304d320bf76c55ae1b1";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

describe("Tuesday market sanity gate", () => {
  const week = 1798070400;
  const cutoff = Date.parse("2026-12-29T08:00:00Z") / 1000;
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("uses Tuesday 07:45 UTC even on a delayed retry and keeps sub-micro prices", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(cutoff * 1000 - 1);
    const fetch = vi.fn(async () => Response.json({ coins: {
      [`ethereum:${CRV}`]: { price: 0.0000008, timestamp: cutoff - 14400 },
    } }));
    vi.stubGlobal("fetch", fetch);
    await expect(delegatorPrices([CRV], week)).rejects.toThrow("cutoff");
    expect(fetch).not.toHaveBeenCalled();
    now.mockReturnValue((cutoff + 86400) * 1000);
    await expect(delegatorPrices([CRV], week)).resolves.toEqual({
      asOf: cutoff - 900, prices: { [CRV]: 0.0000008 }, observations: { [CRV]: cutoff - 14400 },
    });
    expect(fetch).toHaveBeenCalledWith(`https://coins.llama.fi/prices/historical/${cutoff - 900}/ethereum:${CRV}?searchWidth=4h`, expect.anything());
  });

  it.each([undefined, cutoff - 14401, cutoff + 1])("stops without a live fallback for timestamp %s", async timestamp => {
    vi.spyOn(Date, "now").mockReturnValue(cutoff * 1000);
    const fetch = vi.fn(async () => Response.json({ coins: { [`ethereum:${CRV}`]: { price: 1, timestamp } } }));
    vi.stubGlobal("fetch", fetch);
    await expect(delegatorPrices([CRV], week)).rejects.toThrow("invalid historical delegator price");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("usdToPico", () => {
  it("converts via decimal string, keeping tiny and huge prices exact", () => {
    expect(usdToPico(1, "t")).toBe(10n ** 12n);
    expect(usdToPico(0.5123456789, "t")).toBe(512_345_678_900n);
    expect(usdToPico(0, "t")).toBe(0n);
    // sub-micro-dollar token keeps its significant digits
    expect(usdToPico(0.0000008, "t")).toBe(800_000n);
    // large price stays exact without float-multiply overflow
    expect(usdToPico(100_000, "t")).toBe(100_000n * 10n ** 12n);
  });
  it("rejects invalid prices", () => {
    expect(() => usdToPico(-1, "t")).toThrow("invalid USD price");
    expect(() => usdToPico(Number.NaN, "t")).toThrow("invalid USD price");
  });
});

describe("realized VoteMarket proceeds", () => {
  it("adds fractional proceeds across platforms and repeated sales before rounding", () => {
    const { weights, sources } = proceedsWeights(
      { [A]: { [CRV]: 1n }, [B]: { [CRV]: 3n } },
      { [A]: { [CRV]: 1n, [USDC]: 2n } },
      [{ [CRV]: { sold: 1n, shares: 1n } }, { [CRV]: { sold: 4n, shares: 2n }, [USDC]: { sold: 2n, shares: 1n } }],
    );
    // Alice gets 6/5 + 1, Bob 9/5. The last unit goes to Alice.
    expect(splitAmountByWeights(21n, weights)).toEqual({ [A]: 12n, [B]: 9n });
    expect(sources[A].curve + sources[A].fxn).toBe(weights[A]);
    expect(sources[B].fxn).toBe(0n);
  });

  it("rejects missing, short, excess, zero and unearned sales", () => {
    const split = (token: string, sold: bigint, shares = 1n) =>
      proceedsWeights({ [A]: { [CRV]: 3n } }, {}, [{ [token]: { sold, shares } }]);
    expect(() => split(USG, 3n)).toThrow("Unmatched entitlement");
    expect(() => split(CRV, 2n)).toThrow("entitled 3");
    expect(() => split(CRV, 4n)).toThrow("entitled 3");
    expect(() => split(CRV, 3n, 0n)).toThrow("Invalid sale");
    expect(() => proceedsWeights({ [A]: { [CRV]: 3n } }, {},
      [{ [CRV]: { sold: 3n, shares: 1n }, [USG]: { sold: 1n, shares: 2n } }])).toThrow("entitled 0");
  });

  it("leaves out only tokens never sold or dust at the last sale price", async () => {
    const dollar = 10n ** 18n;
    // USDC last sold at 2 crvUSD each, so ten reach the 20 crvUSD limit. The older price would reach it at 2.23.
    const history = [[1_000_000n, 9n * dollar], [1_000_000n, 2n * dollar]];
    const client = { getLogs: async ({ args, fromBlock }: any) => fromBlock > 25_904_232n || !args.sellToken.includes(USDC) ? [] :
      history.map(([amountIn, measuredOut]) => ({ args: { sellToken: USDC, buyToken: CRVUSD, amountIn, measuredOut } })) } as any;
    const batches = [{ [CRV]: { sold: 3n, shares: 8n } }];
    const run = async (token: string, amount: bigint) => {
      const curve = { [A]: { [CRV]: 3n } }, fxn = { [B]: { [token]: amount } };
      const unsold = await unsoldTokens(client, 26_000_000n, curve, fxn, batches);
      return { unsold, split: () => splitAmountByWeights(80n, proceedsWeights(curve, fxn, batches, unsold).weights) };
    };
    const never = await run(USG, 10n ** 40n);
    expect(never.unsold).toEqual({ [USG]: 10n ** 40n });
    expect(never.split()).toEqual({ [A]: 80n });
    expect((await run(USDC, 9_999_999n)).split()).toEqual({ [A]: 80n });
    expect((await run(USDC, 10_000_000n)).split).toThrow("Unmatched entitlement");
    expect((await run(CRVUSD.toLowerCase(), 20n * dollar)).split).toThrow("Unmatched entitlement");
  });

  it("stops while Votium we sell is left, and tolerates dust, unlisted tokens and extra sales", async () => {
    const client = { getLogs: async ({ args, fromBlock }: any) => fromBlock > 25_904_232n || !args.sellToken.includes(CRV) ? [] :
      [{ args: { sellToken: CRV, buyToken: CRVUSD, amountIn: 2n, measuredOut: 10n ** 18n } }] } as any;
    // Two sales of the same token count together. CRV last sold at 0.5 crvUSD per unit, so forty units are worth 20.
    const run = (sold: bigint) => unsoldVotium(client, 26_000_000n, { [CRV]: 100n, [USG]: 7n },
      [{ [CRV]: { sold: 50n, shares: 1n } }, { [CRV]: { sold: sold - 50n, shares: 1n } }]);
    await expect(run(60n)).rejects.toThrow(`Votium sale incomplete: 40 base units of ${CRV}`);
    expect(await run(61n)).toEqual({ [CRV]: 39n, [USG]: 7n });
    expect(await run(101n)).toEqual({ [USG]: 7n });
  });

  it("pairs each sale with one mint to the distributor, even when a batch total looks correct", () => {
    const word = (n: number) => toHex(n, { size: 32 });
    const move = (address: Hex, from: Hex, to: Hex, n: number) => ({ address, data: word(n),
      topics: [getEventSelector("Transfer(address,address,uint256)"), pad(from), pad(to)] });
    const batch = (token: Hex, n: number) => [move(token, VLCVX_RECIPIENT, SWAP_EXECUTOR, 7),
      move(CRVUSD, A, ALL_MIGHT_V2, 6),
      { address: SWAP_EXECUTOR, topics: [getEventSelector("Swapped(bytes32,bytes32,address,address,address,uint256,uint256)"),
        zeroHash, "0xea7e38847ebc22d4e3f198e1815bf045fba2ad34ffd17b0a6e027182f128ed17", pad(token)],
        data: concatHex([pad(CRVUSD), pad(A), word(7), word(6)]) },
      move(CRVUSD, ALL_MIGHT_V2, SCRVUSD, 6), move(SCRVUSD, zeroAddress, VLCVX_DELEGATORS_MERKLE, n),
      { address: SCRVUSD, topics: [getEventSelector("Deposit(address,address,uint256,uint256)"), pad(ALL_MIGHT_V2), pad(VLCVX_DELEGATORS_MERKLE)],
        data: concatHex([word(6), word(n)]) }];
    const logs = [...batch(CRV, 4), ...batch(USDC, 5)];
    const read = (events: typeof logs, votium = false) => readProceeds({ status: "success", transactionHash: zeroHash,
      to: "0x067e4f59f6bd026897d771fa430ca261d7c35205", logs: events } as unknown as TransactionReceipt,
      { txHash: zeroHash, amount: 9n }, votium);
    expect(read(logs)).toEqual({ [CRV]: { sold: 7n, shares: 4n }, [USDC]: { sold: 7n, shares: 5n } });
    // crvUSD goes from its vault to the deposit without a sale, for exactly what left the vault.
    const direct = (from: Hex, n: number) => [move(CRVUSD, from, ALL_MIGHT_V2, n), ...batch(USDC, 5).slice(3)];
    expect(read([...batch(CRV, 4), ...direct(VLCVX_RECIPIENT, 6)])).toEqual({
      [CRV]: { sold: 7n, shares: 4n }, [CRVUSD.toLowerCase()]: { sold: 6n, shares: 5n } });
    expect(() => read([...batch(CRV, 4), ...direct(VLCVX_RECIPIENT, 7)])).toThrow("Unmatched sale");
    expect(() => read([...batch(CRV, 4), ...direct(VOTIUM_FORWARDER as Hex, 6)])).toThrow("Unmatched sale");
    expect(() => read(logs, true)).toThrow("Unmatched sale");
    expect(() => read(logs.slice(0, -1))).toThrow("Unmatched sale");
    expect(() => read([...logs, logs[5]])).toThrow("Unmatched sale");
    [logs[5], logs[11]] = [logs[11], logs[5]];
    expect(() => read(logs)).toThrow("Unmatched sale");
  });
});
