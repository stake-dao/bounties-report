/**
 * Regression tests for addVotersFromAutoVoter reading auto-voter registrations
 * at the bot's vote. The multicall's blockNumber must be a bigint:
 * viem silently ignores a JS number and reads latest state instead, which paid
 * nobody for gauges whose only voter re-registered after the vote closed
 * (2026-08-04 sdCRV surplus incident).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { AUTO_VOTER_DELEGATION_ADDRESS } from "../../utils/constants";

const USER = "0xe4f02accc88a3000f11afec71c04896127a3aeb5";
const END_BLOCK = 25581555;
const VOTE_BLOCK = END_BLOCK - 800;

const capturedBlockNumbers: unknown[] = [];
const registration = {
  user: USER,
  gauges: [
    "0x95f00391cb5eebcd190eb58728b4ce23dbfa6ac1",
    "0x4e6bb6b7447b7b2aa268c16ab87f4bb48bf57939",
  ],
  weights: [5000n, 5000n],
  killed: false,
};
const registrationAt = vi.fn((_block: unknown) => registration);

vi.mock("../../utils/constants", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getClient: async () => ({
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
        timestamp: BigInt(autoVoter.created) + (blockNumber - BigInt(VOTE_BLOCK)) * 12n,
      }),
      multicall: async (args: { blockNumber?: unknown; contracts: { args: string[] }[] }) => {
        capturedBlockNumbers.push(args.blockNumber);
        return args.contracts.map(({ args: [user] }) => (
          { status: "success", result: { ...registrationAt(args.blockNumber), user } }));
      },
    }),
  };
});

vi.mock("../../utils/cacheUtils", () => ({
  processAllDelegators: vi.fn(async () => [USER]),
}));

vi.mock("../../utils/chainUtils", () => ({
  getBlockNumberByTimestamp: vi.fn(async (time: number) => time === autoVoter.created ? VOTE_BLOCK : END_BLOCK),
}));

const scoreRequests: any[] = [];

vi.mock("axios", () => ({
  default: {
    post: async (_url: string, body: any) => {
      scoreRequests.push(body.params);
      return { data: { result: { scores: [Object.fromEntries(body.params.addresses.map((a: string) => [a, 7093281.81]))] } } };
    },
  },
}));

import { processAllDelegators } from "../../utils/cacheUtils";
import { getBlockNumberByTimestamp } from "../../utils/chainUtils";
import { getVotingPower } from "../../utils/snapshot";
import { addVotersFromAutoVoter, getDelegationVotingPower } from "../../utils/utils";

const proposal = {
  end: 1784642400,
  start: 1784170674,
  created: 1784170674,
  snapshot: "25542094",
  strategies: [],
  space: { id: "sdfxn.eth" },
};

const addressesPerChoice = {
  "0x4e6bB6B7": 276,
  "0x95f00391": 309,
};

const autoVoter = {
  voter: AUTO_VOTER_DELEGATION_ADDRESS,
  created: proposal.end - 9600,
  vp: 9742814,
  choice: { "276": 3546640, "309": 3546640 },
};

describe("addVotersFromAutoVoter vote-block reads", () => {
  beforeEach(() => {
    capturedBlockNumbers.length = 0;
  });

  it("keeps gauge A when a member switches to gauge B after the bot votes but before close", async () => {
    registrationAt.mockImplementationOnce(block => ({
      ...registration,
      gauges: [registration.gauges[Number(block) < VOTE_BLOCK + 1 ? 0 : 1]],
      weights: [10000n],
    }));
    const voters = await addVotersFromAutoVoter(
      proposal.space.id, proposal, [autoVoter], addressesPerChoice, [autoVoter],
    );
    expect(voters.find(v => v.voter === USER)?.choice).toEqual({ "309": 10000 });
  });

  it("queries auto-voter weights at the bot vote block as a bigint", async () => {
    await addVotersFromAutoVoter(
      proposal.space.id,
      proposal,
      [autoVoter],
      addressesPerChoice,
      [autoVoter],
    );

    expect(capturedBlockNumbers).toHaveLength(1);
    expect(typeof capturedBlockNumbers[0]).toBe("bigint");
    expect(capturedBlockNumbers[0]).toBe(BigInt(VOTE_BLOCK));
  });

  it("expands the delegator with their registered weights", async () => {
    const voters = await addVotersFromAutoVoter(
      proposal.space.id,
      proposal,
      [autoVoter],
      addressesPerChoice,
      [autoVoter],
    );

    const expanded = voters.find(
      (v: { voter: string }) => v.voter.toLowerCase() === USER
    );
    expect(expanded).toBeDefined();
    expect(expanded.vp).toBeCloseTo(7093281.81);
    expect(expanded.choice).toEqual({ "276": 5000, "309": 5000 });
    expect(
      voters.some(
        (v: { voter: string }) =>
          v.voter.toLowerCase() === AUTO_VOTER_DELEGATION_ADDRESS.toLowerCase()
      )
    ).toBe(false);
  });

  it("does not count a direct voter again through the auto voter", async () => {
    const directBallot = { voter: USER, choice: { "309": 1 }, vp: 123 };
    const voters = await addVotersFromAutoVoter(
      proposal.space.id,
      proposal,
      [autoVoter, directBallot],
      addressesPerChoice,
      [autoVoter, directBallot],
    );

    const directEntries = voters.filter(
      (v: { voter: string }) => v.voter.toLowerCase() === USER,
    );
    expect(directEntries).toHaveLength(1);
    expect(directEntries[0]).toBe(directBallot);
    expect(directEntries[0].vp).toBe(123);
  });

  it("does not pay a wallet that joined the auto voter between the snapshot and proposal creation", async () => {
    const late = "0x" + "99".repeat(20);
    vi.mocked(processAllDelegators).mockImplementationOnce(async (_space, timestamp) =>
      timestamp >= proposal.created - 60 ? [USER, late] : [USER]);
    const voters = await addVotersFromAutoVoter(
      proposal.space.id, proposal, [autoVoter], addressesPerChoice, [autoVoter],
    );
    expect(voters.map(v => v.voter)).toEqual([USER]);
  });

  it("throws when the bot vote block cannot be resolved", async () => {
    vi.mocked(getBlockNumberByTimestamp).mockResolvedValueOnce(0);

    await expect(
      addVotersFromAutoVoter(proposal.space.id, proposal, [autoVoter], addressesPerChoice, [autoVoter])
    ).rejects.toThrow(/Invalid Ethereum block height/i);
  });
});

describe("score requests", () => {
  const boost = (sampleStep: number, removeTwavp = true) => ({
    name: "sd-vote-boost-twavp-v4",
    network: "1",
    params: { sdToken: "0x01", sampleSize: 10, sampleStep, removeTwavp },
  });
  const delegation = (inner: object) => ({
    name: "delegation",
    network: "1",
    params: { symbol: "delegated", strategies: [inner] },
  });
  const scoredWith = async (space: string, strategies: any[]) => {
    const scored: any = { ...proposal, strategies, space: { id: space } };
    scoreRequests.length = 0;
    await getVotingPower(scored, [USER]);
    if (space !== "sdcrv.eth") {
      await addVotersFromAutoVoter(space, scored, [autoVoter], addressesPerChoice, [autoVoter]);
    }
    await getDelegationVotingPower(scored, [USER], "1");
    return scoreRequests.map((params) => params.strategies);
  };

  it("read every sdFXN sample at the vote block, for voters, auto-voter members and delegators", async () => {
    const strategies = [delegation(boost(5)), boost(5)];
    const pinned = [delegation(boost(1)), boost(1)];

    expect(await scoredWith("sdfxn.eth", strategies)).toEqual([pinned, pinned, [boost(1)]]);
    // The proposal itself is untouched.
    expect(strategies).toEqual([delegation(boost(5)), boost(5)]);
  });

  it("keep sampling when the average is wanted, and leave other spaces as they voted", async () => {
    const averaged = [delegation(boost(5, false)), boost(5, false)];
    expect(await scoredWith("sdfxn.eth", averaged)).toEqual([averaged, averaged, [averaged[1]]]);

    const strategies = [delegation(boost(5)), boost(5)];
    expect(await scoredWith("sdcrv.eth", strategies)).toEqual([strategies, [strategies[1]]]);
    expect(await scoredWith("sdbal.eth", strategies)).toEqual([strategies, strategies, [strategies[1]]]);
  });
});
