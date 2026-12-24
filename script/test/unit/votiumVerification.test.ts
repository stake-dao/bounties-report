import fs from "fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expandDelegateVotes } from "../../shared/effectiveVotes";
import { getContributingWeightsAtVote, getOnChainDelegators } from "../../utils/onChainDelegation";
import { fetchBribes } from "../../vlCVX/claims/generateConvexVotium";
import {
  invalidateVotiumVerification,
  publishVotiumVerification,
  type VotiumVerification,
} from "../../vlCVX/claims/votiumVerification";

vi.mock("../../utils/onChainDelegation", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../utils/onChainDelegation")>(),
  getOnChainDelegators: vi.fn(),
  getContributingWeightsAtVote: vi.fn(),
}));

const OUTPUT_DIR = "weekly-bounties/1796860800/votium";
const REWARDS = `${OUTPUT_DIR}/forwarders_voted_rewards.json`;
const SIDECAR = `${OUTPUT_DIR}/votium_verification.json`;
const CURVE_URL = "https://api.llama.airforce/bribes/votium/cvx-crv";
const FXN_URL = "https://api.llama.airforce/bribes/votium/cvx-fxn";
const PROPOSAL = { id: "19", end: 1_796_745_600, snapshot: "230", author: "0xAA" };
const ROUND_DATA = {
  epoch: { end: PROPOSAL.end, bribes: [{ token: "CRV" }, { token: "FXN" }] },
  stats: { values: [4, 2] },
};
const ROUND = {
  url: `${CURVE_URL}/80`, fetchedAt: PROPOSAL.end + 1,
  proposalId: PROPOSAL.id, proposalEnd: PROPOSAL.end, epoch: 230,
  data: ROUND_DATA, delegators: { "0xaa": ["0xcc", "0xbb"] },
};
const EVIDENCE: VotiumVerification = {
  schemaVersion: 1, period: 1_796_860_800, generatedAt: ROUND.fetchedAt,
  rounds: { curve: ROUND, fxn: { ...ROUND, url: `${FXN_URL}/80` } },
  claimWindow: { fromBlock: "20000000", toBlock: "20300000" },
  prices: {}, tokens: {},
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Votium round evidence", () => {
  it("records the selected, aligned response with its pinned proposal and snapshot epoch", async () => {
    vi.spyOn(Date, "now").mockReturnValue(ROUND.fetchedAt * 1000);
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ rounds: [80, 81] }))
      .mockResolvedValueOnce(Response.json({ epoch: { end: PROPOSAL.end + 7 * 86400 } }))
      .mockResolvedValueOnce(Response.json(ROUND_DATA));
    vi.stubGlobal("fetch", fetch);

    await expect(fetchBribes("cvx-crv", PROPOSAL, ROUND.delegators)).resolves.toEqual(ROUND);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${CURVE_URL}/rounds`, `${CURVE_URL}/81`, `${CURVE_URL}/80`,
    ]);
  });

  it("rejects a non-successful round response even if the body looks usable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ rounds: [80] }))
      .mockResolvedValueOnce(Response.json(ROUND_DATA, { status: 503 }));
    vi.stubGlobal("fetch", fetch);

    await expect(fetchBribes("cvx-fxn", PROPOSAL, {})).rejects.toThrow(`HTTP 503: ${FXN_URL}/80`);
  });

  it("retains the full active set in source order, including zero helper votes", async () => {
    const client = { multicall: vi.fn().mockResolvedValue([1n, 0n]) };
    vi.mocked(getOnChainDelegators).mockResolvedValue(["0xCC", "0xBB"]);
    vi.mocked(getContributingWeightsAtVote).mockResolvedValue({ "0xcc": 0, "0xbb": 1 });
    const delegators: Record<string, string[]> = {};
    const choice = { "1": 1 };

    // A two-member set suppresses the 0.15 residual; the zero-VP wallet
    // remains in the evidence, even though it has no expanded vote.
    const votes = [{ voter: "0xAA", vp: 1.15, choice }, { voter: "0xDD", vp: 1, choice }];
    await expect(expandDelegateVotes(votes, PROPOSAL, client, delegators)).resolves.toEqual([
      { voter: "0xBB", vp: 1, choice, viaDelegate: "0xAA" },
      { voter: "0xDD", vp: 1, choice },
    ]);
    expect(delegators).toEqual({ "0xaa": ["0xcc", "0xbb"] });
  });
});

describe("Votium evidence and rewards file lifecycle", () => {
  it("invalidates both prior inputs and publishes evidence first without changing arrays", () => {
    const rm = vi.spyOn(fs, "rmSync").mockImplementation(() => {});
    const write = vi.spyOn(fs, "writeFileSync").mockImplementation(() => {});

    invalidateVotiumVerification(OUTPUT_DIR);
    publishVotiumVerification(OUTPUT_DIR, EVIDENCE, '{"tokenAllocations":{}}');

    expect(rm.mock.calls).toEqual([[REWARDS, { force: true }], [SIDECAR, { force: true }]]);
    expect(write.mock.calls.map(([name]) => name)).toEqual([SIDECAR, REWARDS]);
    expect(JSON.parse(String(write.mock.calls[0][1]))).toEqual(EVIDENCE);
    expect(write.mock.calls[1][1]).toBe('{"tokenAllocations":{}}');
  });

  it.each([SIDECAR, REWARDS])("removes both inputs on a failed write to %s", (failedFile) => {
    const rm = vi.spyOn(fs, "rmSync").mockImplementation(() => {});
    const write = vi.spyOn(fs, "writeFileSync").mockImplementation((file) => {
      if (file === failedFile) throw new Error("write failed");
    });

    expect(() => publishVotiumVerification(OUTPUT_DIR, EVIDENCE, "{}")).toThrow("write failed");
    expect(write.mock.calls.map(([name]) => name)).toEqual(failedFile === SIDECAR ? [SIDECAR] : [SIDECAR, REWARDS]);
    expect(rm.mock.calls).toEqual([[REWARDS, { force: true }], [SIDECAR, { force: true }]]);
  });
});
