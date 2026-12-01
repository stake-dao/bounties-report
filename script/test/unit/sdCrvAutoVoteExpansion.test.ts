import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTO_VOTER_DELEGATION_ADDRESS, SDCRV_SPACE } from "../../utils/constants";
import { addVotersFromAutoVoter } from "../../utils/utils";
import { createMultiMerkle } from "../../utils/merkle/createMultiMerkle";

const mocks = vi.hoisted(() => ({
  hub: vi.fn(), scores: vi.fn(), getBlock: vi.fn(), blockByTime: vi.fn(), registrations: vi.fn(),
}));
vi.mock("graphql-request", async (original) => ({ ...await original<object>(), default: mocks.hub }));
vi.mock("axios", () => ({ default: { post: mocks.scores } }));
vi.mock("../../utils/constants", async (original) => ({
  ...await original<object>(), getClient: async () => ({ getBlock: mocks.getBlock }),
}));
vi.mock("../../utils/chainUtils", () => ({ getBlockNumberByTimestamp: mocks.blockByTime }));
vi.mock("../../utils/sdCrvAutoVoteArchive", () => ({ getSdCrvAutoVoteRegistrations: mocks.registrations }));
vi.mock("../../utils/cacheUtils", () => ({ processAllDelegators: async () => [] }));

const ts = 1780000000;
const pooled = "0x" + "aa".repeat(20), direct = "0x" + "bb".repeat(20), zero = "0x" + "cc".repeat(20);
const gaugeA = "0x" + "11".repeat(20), gaugeB = "0x" + "22".repeat(20);
const proposal = {
  id: "proposal", space: { id: SDCRV_SPACE }, created: ts + 10, start: ts + 20,
  end: ts + 300, snapshot: "5", choices: [gaugeA, gaugeB].map(g => "Gauge - " + g.slice(0, 17) + "…"),
};
const strategy = { name: "delegation", network: "1", params: {} };
const bot = { voter: AUTO_VOTER_DELEGATION_ADDRESS, id: "bot-ballot", created: ts + 100, choice: { 1: 85, 2: 15 }, vp: 100 };
const directBallot = { voter: direct, choice: { 1: 1 }, vp: 18 };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.hub.mockImplementation(async (_endpoint, query: string, vars) => {
    if (query.includes("query VoteHistory")) return {
      settings: { network: "1", strategies: [strategy] }, proposal: [{ mci: 1 }], ballot: [{ mci: 2 }],
    };
    if (query.includes("query ScoringSettings")) return { messages: [] };
    if (query.includes("query SdCrvVotes") && vars.where.proposal === proposal.id && vars.where.vp === 0) {
      return { votes: [{ id: "zero-vp-ballot", voter: zero, vp: 0, choice: { 2: 1 }, created: ts + 200 }] };
    }
    throw new Error("Unexpected Hub query");
  });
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
    const voters = await addVotersFromAutoVoter(SDCRV_SPACE, proposal, [bot, directBallot], {});
    expect(mocks.registrations).toHaveBeenCalledWith(expect.anything(), 10n, 100n);
    expect(mocks.blockByTime).not.toHaveBeenCalledWith(proposal.end, "before", 1);
    // Both direct accounts contributed to the signed aggregate. Only the positive
    // direct ballot is paid (once, using its own gauge and VP, not the bot's).
    expect(voters).toEqual([directBallot, { voter: pooled, vp: 60, choice: { 1: 60 } }]);
  });

  it("does not return a payout when the historical inputs cannot reproduce a signed gauge", async () => {
    await expect(addVotersFromAutoVoter(SDCRV_SPACE, proposal, [
      { ...bot, choice: { ...bot.choice, 3: 50 } }, directBallot,
    ], {})).rejects.toThrow(/sdCRV/i);
  });

  it("allocates both funded gauges to exact Merkle leaves without paying the direct account twice", async () => {
    const other = "0x" + "dd".repeat(20);
    mocks.hub.mockResolvedValueOnce({ proposal: { ...proposal, strategies: [strategy] } })
      .mockResolvedValueOnce({ votes: [
        bot, { ...directBallot, id: "direct", created: ts + 150 },
        { voter: other, id: "other", created: ts + 140, choice: { 2: 1 }, vp: 15 },
      ] });
    mocks.scores.mockResolvedValueOnce({ data: { result: { scores: [{
      [bot.voter]: 100, [direct]: 18, [other]: 15,
    }] } } });
    const { merkle } = await createMultiMerkle(
      [proposal.id], SDCRV_SPACE, [], { [gaugeA]: 78, [gaugeB]: 30 }, {}, {},
    );
    // On A, split 60:18. On B, the independent voter gets all 30:
    // a duplicate auto credit would pay the direct account an extra 15 from B.
    const unit = 10n ** 18n;
    expect(Object.fromEntries(Object.entries(merkle.merkle).map(([voter, leaf]) =>
      [voter, BigInt((leaf as { amount: { toString(): string } }).amount.toString())]))).toEqual({
      [pooled]: 60n * unit, [direct]: 18n * unit, [other]: 30n * unit,
    });
    expect(BigInt(merkle.total.toString())).toBe(108n * unit);
  });

  it("refuses a wallet reported in both the positive and zero-VP result sets", async () => {
    await expect(addVotersFromAutoVoter(SDCRV_SPACE, proposal, [
      bot, directBallot, { ...directBallot, voter: zero },
    ], {})).rejects.toThrow(/Conflicting accepted sdCRV ballots/);
  });
});
