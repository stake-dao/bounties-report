import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTO_VOTER_DELEGATION_ADDRESS, DELEGATION_ADDRESS, SDCRV_SPACE } from "../../utils/constants";
import { addVotersFromAutoVoter } from "../../utils/utils";
import { createMultiMerkle } from "../../utils/merkle/createMultiMerkle";

const mocks = vi.hoisted(() => ({
  hub: vi.fn(), scores: vi.fn(), getBlock: vi.fn(), blockByTime: vi.fn(), registrations: vi.fn(),
  delegators: vi.fn(),
}));
vi.mock("graphql-request", async (original) => ({ ...await original<object>(), default: mocks.hub }));
vi.mock("axios", () => ({ default: { post: mocks.scores } }));
vi.mock("../../utils/constants", async (original) => ({
  ...await original<object>(), getClient: async () => ({ getBlock: mocks.getBlock }),
}));
vi.mock("../../utils/chainUtils", () => ({ getBlockNumberByTimestamp: mocks.blockByTime }));
vi.mock("../../utils/sdCrvAutoVoteArchive", () => ({ getSdCrvAutoVoteRegistrations: mocks.registrations }));
vi.mock("../../utils/cacheUtils", () => ({ checkDelegationPair: vi.fn(), processAllDelegators: mocks.delegators }));

const ts = 1780000000;
const pooled = "0x" + "aa".repeat(20), direct = "0x" + "bb".repeat(20), zero = "0x" + "cc".repeat(20);
const gaugeA = "0x" + "11".repeat(20), gaugeB = "0x" + "22".repeat(20);
const proposal = {
  id: "proposal", author: AUTO_VOTER_DELEGATION_ADDRESS,
  space: { id: SDCRV_SPACE, admins: [], members: [AUTO_VOTER_DELEGATION_ADDRESS] },
  created: ts + 10, start: ts + 20,
  end: ts + 300, snapshot: "5", choices: [gaugeA, gaugeB].map(g => "Gauge - " + g.slice(0, 17) + "…"),
};
const strategy = { name: "delegation", network: "1", params: {} };
const bot = { voter: AUTO_VOTER_DELEGATION_ADDRESS, id: "bot-ballot", created: ts + 100, choice: { 1: 85, 2: 15 }, vp: 100 };
const directBallot = { voter: direct, id: "direct", created: ts + 150, choice: { 1: 1 }, vp: 18 };
const zeroBallot = { voter: zero, id: "zero-vp", created: ts + 200, choice: { 2: 1 }, vp: 0 };
const acceptedBallots = [zeroBallot, directBallot, bot];

beforeEach(() => {
  vi.resetAllMocks();
  mocks.hub.mockImplementation(async (_endpoint, query: string, vars) => {
    if (query.includes("query SdCrvProposalStrategies") && vars.id === proposal.id && !query.includes("messages")) return {
      proposal: { network: "1", strategies: [strategy] },
    };
    throw new Error("Unexpected Hub query");
  });
  mocks.delegators.mockResolvedValue([]);
  mocks.blockByTime.mockImplementation(async (at: number) => at - ts);
  mocks.getBlock.mockImplementation(async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: BigInt(ts) + blockNumber }));
  mocks.registrations.mockImplementation(async (_client, _creationBlock, preferenceBlock) => {
    const changedAfterVote = preferenceBlock > 100n;
    return [[pooled, changedAfterVote ? gaugeB : gaugeA], [direct, gaugeB], [zero, gaugeA]]
      .map(([voter, gauge]) => ({ voter, registration: { user: voter, gauges: [gauge], weights: [10000n], killed: false } }));
  });
  const scores = { [pooled]: 60, [direct]: 15, [zero]: 25 };
  mocks.scores.mockImplementation(async (_url, { params }) => {
    if (!params.strategies.length) return { data: { result: { scores: [] } } };
    expect(params).toMatchObject({ space: SDCRV_SPACE, strategies: [strategy], snapshot: 5, network: "1" });
    expect(params.addresses).toHaveLength(1);
    const [address] = params.addresses;
    return { data: { result: { scores: [{ [address]: scores[address] }] } } };
  });
});

describe("sdCRV reward voter expansion", () => {
  it("uses the signed ballot's preferences and pays neither direct account through the bot", async () => {
    const voters = await addVotersFromAutoVoter(SDCRV_SPACE, proposal, [bot, directBallot], {}, acceptedBallots);
    expect(mocks.registrations).toHaveBeenCalledWith(expect.anything(), 5n, 100n);
    expect(mocks.blockByTime).not.toHaveBeenCalledWith(proposal.end, "before", 1);
    // Both direct accounts contributed to the signed aggregate. Only the positive
    // direct ballot is paid (once, using its own gauge and VP, not the bot's).
    expect(voters).toEqual([directBallot, { voter: pooled, vp: 60, choice: { 1: 60 } }]);
  });

  it("does not return a payout when the historical inputs cannot reproduce a signed gauge", async () => {
    await expect(addVotersFromAutoVoter(SDCRV_SPACE, proposal, [
      { ...bot, choice: { ...bot.choice, 3: 50 } }, directBallot,
    ], {}, acceptedBallots)).rejects.toThrow(/sdCRV/i);
  });

  it("allocates both funded gauges to exact Merkle leaves without paying the direct account twice", async () => {
    const other = "0x" + "dd".repeat(20);
    const otherBallot = { voter: other, id: "other", created: ts + 140, choice: { 2: 1 }, vp: 15 };
    const votes = [zeroBallot, directBallot, otherBallot, bot];
    mocks.hub.mockResolvedValueOnce({ proposal: { ...proposal, strategies: [strategy], votes: votes.length } })
      .mockResolvedValueOnce({ votes });
    mocks.scores.mockImplementationOnce(async (_url, { params }) => {
      expect(new Set(params.addresses)).toEqual(new Set([bot.voter, direct, other]));
      return { data: { result: { scores: [{ [bot.voter]: 100, [direct]: 18, [other]: 15 }] } } };
    });
    const { merkle } = await createMultiMerkle(
      [proposal.id], SDCRV_SPACE, [], { [gaugeA]: 78, [gaugeB]: 30 }, {},
    );
    expect(mocks.hub.mock.calls.filter(([, query]) => query.includes("query SdCrvVotes"))).toHaveLength(1);
    // On A, split 60:18. On B, the independent voter gets all 30:
    // a duplicate auto credit would pay the direct account an extra 15 from B.
    const unit = 10n ** 18n;
    expect(Object.fromEntries(Object.entries(merkle.merkle).map(([voter, leaf]) =>
      [voter, BigInt((leaf as { amount: { toString(): string } }).amount.toString())]))).toEqual({
      [pooled]: 60n * unit, [direct]: 18n * unit, [other]: 30n * unit,
    });
    expect(BigInt(merkle.total.toString())).toBe(108n * unit);
  });

  it("pays a balance once when its delegate voted and it joined Stake DAO before proposal creation", async () => {
    // Snapshot block: switcher delegates to its second wallet, which votes with its 60.
    // Three blocks later, and still before creation, switcher delegates to Stake DAO.
    const switcher = "0x" + "ee".repeat(20), secondWallet = "0x" + "ff".repeat(20), honest = "0x" + "dd".repeat(20);
    const stakeDao = DELEGATION_ADDRESS.toLowerCase();
    const joined = { [honest]: ts + 1, [switcher]: ts + 8 };
    mocks.delegators.mockImplementation(async (_space, timestamp: number) =>
      Object.entries(joined).filter(([, at]) => at <= timestamp).map(([wallet]) => wallet));
    const votes = [[secondWallet, 60], [stakeDao, 40]].map(([voter, vp], i) =>
      ({ voter, id: `ballot-${i}`, created: ts + 140 - i, choice: { 1: 1 }, vp }));
    const raw = { name: "sd-vote-boost", network: "1", params: {} };
    mocks.hub.mockResolvedValueOnce({ proposal: { ...proposal, strategies: [strategy, raw], votes: votes.length } })
      .mockResolvedValueOnce({ votes });
    const own = { [switcher]: 60, [honest]: 40 };
    const delegated = { [secondWallet]: 60, [stakeDao]: 40 };
    const pick = (powers: Record<string, number>, addresses: string[]) =>
      Object.fromEntries(addresses.map(a => a.toLowerCase()).filter(a => powers[a]).map(a => [a, powers[a]]));
    mocks.scores.mockImplementation(async (_url, { params }) => ({ data: { result: { scores:
      params.strategies.map((s: { name: string }) => pick(s.name === "delegation" ? delegated : own, params.addresses)),
    } } }));

    const { merkle } = await createMultiMerkle([proposal.id], SDCRV_SPACE, [], { [gaugeA]: 100 }, {});
    const unit = 10n ** 18n;
    expect(Object.fromEntries(Object.entries(merkle.merkle).map(([voter, leaf]) =>
      [voter, BigInt((leaf as { amount: { toString(): string } }).amount.toString())]))).toEqual({
      [secondWallet]: 60n * unit, [honest]: 40n * unit,
    });
  });

  it("keeps the direct ballot when the bot has zero accepted voting power", async () => {
    const zeroPowerBot = { ...bot, vp: 0 };
    const voters = await addVotersFromAutoVoter(SDCRV_SPACE, proposal, [directBallot], {}, [
      directBallot, zeroPowerBot,
    ]);
    expect(voters).toEqual([directBallot]);
    expect(mocks.registrations).not.toHaveBeenCalled();
  });
});
