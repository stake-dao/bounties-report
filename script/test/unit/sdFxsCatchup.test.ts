import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getAddress } from "viem";
import fixture from "../fixtures/sdfxs-history.json";
import octoberTree from "../../../bounties-reports/1791417600/sdTkns/sdtkns_merkle_252.json";
import { generateSdFxsCatchup } from "../../sdTkns/generateUniversalMerkleFrax";
import { checkSdFxsCumulative, readSdFxsInput, readSdFxsTree, type SdFxsInput } from "../../sdTkns/sdFxsSafety";
import { generateMerkleTree, mergeMerkleData } from "../../shared/merkle/generateMerkleTree";
import { allocateSdFxs } from "../../utils/merkle/sdFxsAllocation";
import { getSdFXSTransfersOnFraxtal } from "../../reports/fraxtalFetcher";
import { getClient } from "../../utils/getClients";
import { getProposal, getVoters } from "../../utils/snapshot";
import { processAllDelegators } from "../../utils/cacheUtils";
import { getSdFxsVotingPower } from "../../utils/sdfxsVotingPower";
import { verifyAllSpacesAgainstRPC } from "../../utils/delegationRPCUtils";
import { DELEGATION_ADDRESS, FRAXTAL_SD_FXS } from "../../utils/constants";

vi.mock("../../utils/getClients", () => ({ getClient: vi.fn() }));
vi.mock("../../utils/snapshot", async importOriginal => ({ ...await importOriginal(), getProposal: vi.fn(), getVoters: vi.fn() }));
vi.mock("../../utils/cacheUtils", () => ({ processAllDelegators: vi.fn() }));
vi.mock("../../utils/sdfxsVotingPower", () => ({ getSdFxsVotingPower: vi.fn() }));
vi.mock("../../utils/delegationRPCUtils", () => ({ verifyAllSpacesAgainstRPC: vi.fn() }));

const token = getAddress(FRAXTAL_SD_FXS);
const [alice, bob] = Object.keys(octoberTree.claims);
const gauge = "0x4c9AD8c53d0a001E7fF08a3E5E26dE6795bEA5ac";
// Historical proposal, ballots, tree and actual reserve reads. Positive controls
// below mock 11 wei of NEW funding and 1:2 scores, not production readiness.
const input: SdFxsInput = {
  period: 1792022400, proposalId: fixture.proposal.id,
  snapshotBlock: fixture.proposal.snapshot, delegationBlock: 26144624,
  fraxtalSnapshotBlock: 42307038, ethereumFromBlock: 26140000, ethereumToBlock: 26607743,
  reserveBlock: 45011191, fraxtalFromBlock: 45011192, fraxtalToBlock: 45095332,
  baselineRoot: fixture.baseline.root, rewards: [{ gauge, amountWei: "11" }],
};

describe("sdFXS historical catch-up", () => {
  let directory: string;
  let incoming: bigint;
  let newFunding: bigint;
  let claimsSinceReserve: bigint;
  const client = { getChainId: vi.fn(), readContract: vi.fn(), multicall: vi.fn(), getLogs: vi.fn(), getBlock: vi.fn() };
  const output = () => path.join(directory, String(input.period), "sdTkns/sdtkns_merkle_252.json");
  const writeTree = (period: string, tree: unknown) => {
    const file = path.join(directory, period, "sdTkns/sdtkns_merkle_252.json");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(tree));
  };

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "sdfxs-catchup-"));
    writeTree("1791417600", octoberTree);
    writeTree("latest", octoberTree);
    incoming = 11n; newFunding = 11n; claimsSinceReserve = 0n;
    client.getChainId.mockResolvedValue(252);
    client.readContract.mockImplementation(async ({ functionName, blockNumber }) => functionName === "root"
      ? fixture.baseline.root
      : BigInt(fixture.baseline.balance) + (blockNumber === BigInt(input.reserveBlock) ? 0n : newFunding - claimsSinceReserve));
    client.multicall.mockImplementation(async ({ contracts, blockNumber }) => contracts.map(({ args: [account, reward] }) => {
      const record = fixture.baseline.claimed.find(x => x.account.toLowerCase() === account.toLowerCase() && x.token.toLowerCase() === reward.toLowerCase());
      return BigInt(record?.claimed ?? "0") + (blockNumber !== BigInt(input.reserveBlock) && account === alice ? claimsSinceReserve : 0n);
    }));
    client.getLogs.mockImplementation(async ({ fromBlock, toBlock }) => incoming === 0n || fromBlock > 45011192n || toBlock < 45011192n ? [] : [{
      transactionHash: `0x${"ab".repeat(32)}`, logIndex: 7, blockNumber: 45011192n, args: { value: incoming }, removed: false,
    }]);
    client.getBlock.mockImplementation(async ({ blockNumber }) => ({ number: blockNumber, hash: fixture.baseline.blockHash, timestamp: 1797001375n }));
    vi.mocked(getClient).mockImplementation(async chain => chain === 252 ? client as any : {
      getChainId: async () => 1,
      getBlock: async ({ blockNumber }) => ({ number: blockNumber, hash: fixture.baseline.blockHash,
        timestamp: BigInt(fixture.proposal.created + (blockNumber === BigInt(input.delegationBlock) + 1n ? 1 : 0)) }),
    } as any);
    vi.mocked(getProposal).mockResolvedValue(structuredClone(fixture.proposal) as any);
    vi.mocked(getVoters).mockResolvedValue(structuredClone(fixture.proposal.ballots) as any);
    vi.mocked(processAllDelegators).mockResolvedValue([alice, bob]);
    vi.mocked(getSdFxsVotingPower).mockImplementation(async () => ({ [alice]: 1, [bob]: 2, [DELEGATION_ADDRESS]: 0 }));
    vi.mocked(verifyAllSpacesAgainstRPC).mockResolvedValue();
  });
  afterEach(() => { rmSync(directory, { recursive: true, force: true }); vi.resetAllMocks(); });

  it("uses October ballots regardless of today's date, preserves every entitlement, and leaves latest untouched", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2030, 0, 1));
    const latest = readFileSync(path.join(directory, "latest/sdTkns/sdtkns_merkle_252.json"), "utf8");
    const evidence = await generateSdFxsCatchup([input], directory);
    const result = readSdFxsTree(output()); // Verify every generated proof as well as the root.
    for (const [account, claim] of Object.entries(octoberTree.claims)) {
      expect(BigInt(result.claims[account].tokens[token].amount)).toBe(BigInt(claim.tokens[token].amount) + (account === alice ? 3n : account === bob ? 7n : 0n));
    }
    expect(evidence.funding.increase).toBe("10");
    expect(evidence.periods[0].dust).toBe("1");
    expect(readFileSync(path.join(directory, "latest/sdTkns/sdtkns_merkle_252.json"), "utf8")).toBe(latest);
    await expect(generateSdFxsCatchup([input], directory)).rejects.toThrow("already exists");
    vi.mocked(Date.now).mockRestore();
  });

  it("blocks unfunded catch-up despite the historical balance exceeding known unclaimed leaves", async () => {
    incoming = 0n; newFunding = 0n;
    await expect(generateSdFxsCatchup([input], directory)).rejects.toThrow("Insufficient sdFXS funding");
    expect(existsSync(output())).toBe(false);
  });

  it("excludes a direct voter's power from the delegation split", async () => {
    vi.mocked(getVoters).mockResolvedValue([
      ...fixture.proposal.ballots,
      { voter: alice, vp: 1, choice: { 57: 1 } },
    ] as any);
    await generateSdFxsCatchup([input], directory);
    const result = readSdFxsTree(output());
    expect(result.claims[alice].tokens[token].amount).toBe(octoberTree.claims[alice].tokens[token].amount);
    expect(BigInt(result.claims[bob].tokens[token].amount)).toBe(BigInt(octoberTree.claims[bob].tokens[token].amount) + 10n);
  });

  it("deduplicates funding shared by two periods and never merges the baseline twice", async () => {
    newFunding = 22n; // A separate untraced deposit cannot justify counting one log twice.
    const second = { ...input, period: input.period + 604800 };
    await expect(generateSdFxsCatchup([input, second], directory)).rejects.toThrow("exceed pinned incoming");
    incoming = 22n;
    const evidence = await generateSdFxsCatchup([second, input], directory);
    const result = readSdFxsTree(path.join(directory, String(second.period), "sdTkns/sdtkns_merkle_252.json"));
    expect(evidence.funding.increase).toBe("20");
    expect(BigInt(result.claims[alice].tokens[token].amount)).toBe(BigInt(octoberTree.claims[alice].tokens[token].amount) + 6n);
  });

  it("allows legitimate claims after the reserve pin without spending the reserve on new rewards", async () => {
    claimsSinceReserve = 1n;
    const evidence = await generateSdFxsCatchup([input], directory);
    expect(evidence.funding.required).toBe((BigInt(fixture.baseline.balance) + 9n).toString());
  });

  it("refuses duplicate periods, wrong snapshot IDs, stale delegation data and a changed active root before writing", async () => {
    await expect(generateSdFxsCatchup([input, input], directory)).rejects.toThrow("Duplicate sdFXS period");
    await expect(generateSdFxsCatchup([{ ...input, snapshotBlock: input.snapshotBlock + 1 }], directory)).rejects.toThrow("Historical proposal");
    vi.mocked(verifyAllSpacesAgainstRPC).mockRejectedValueOnce(new Error("Delegation verification failed"));
    await expect(generateSdFxsCatchup([input], directory)).rejects.toThrow("Delegation verification failed");
    client.readContract.mockResolvedValue(`0x${"00".repeat(32)}`);
    await expect(generateSdFxsCatchup([input], directory)).rejects.toThrow("baseline root changed");
    expect(existsSync(output())).toBe(false);
  });

  it.each(["reduce", "remove"])("blocks %s of a baseline entitlement", async action => {
    const distribution = Object.fromEntries(Object.entries(octoberTree.claims).map(([a, claim]) => [a, { [token]: claim.tokens[token].amount }]));
    if (action === "remove") delete distribution[alice];
    else distribution[alice][token] = (BigInt(distribution[alice][token]) - 1n).toString();
    await expect(checkSdFxsCumulative(client as any, input, octoberTree, generateMerkleTree(distribution))).rejects.toThrow(/removed|reduced/);
  });

  it("rejects any new leaf below the already-claimed amount", async () => {
    client.multicall.mockImplementation(async ({ contracts }) => contracts.map(() => 10n ** 30n));
    const proposed = mergeMerkleData(octoberTree, generateMerkleTree({ [alice]: { [token]: "10" } }));
    await expect(checkSdFxsCumulative(client as any, input, octoberTree, proposed)).rejects.toThrow("claimedOnChain");
  });

  it("stops the transfer scan at its explicit inclusive endpoint", async () => {
    const result = await getSdFXSTransfersOnFraxtal({ fromBlock: 45011192, toBlock: 45011192 });
    expect(result.amount).toBe(11n);
    expect(result.transfers).toHaveLength(1);
    client.getLogs.mockResolvedValueOnce([{ transactionHash: "0x123", logIndex: 0, blockNumber: 45011193n, args: { value: 1n } }]);
    await expect(getSdFXSTransfersOnFraxtal({ fromBlock: 45011192, toBlock: 45011192 })).rejects.toThrow("outside pinned range");
  });

  it("rejects numeric/fractional amounts and funding windows containing the protected reserve", () => {
    const file = path.join(directory, "input.json");
    for (const invalid of [
      { ...input, rewards: [{ gauge, amountWei: 11 }] },
      { ...input, rewards: [{ gauge, amountWei: "1.5" }] },
      { ...input, fraxtalFromBlock: input.reserveBlock },
      { ...input, delegationBlock: undefined },
    ]) {
      writeFileSync(file, JSON.stringify(invalid));
      expect(() => readSdFxsInput(file)).toThrow();
    }
  });
});

it("keeps reward wei exact above Number.MAX_SAFE_INTEGER and accounts for floor dust", () => {
  const result = allocateSdFxs([{ gauge, amountWei: "10000000000000000001" }], fixture.proposal.choices,
    [{ voter: alice, vp: 1, choice: { 57: 1, 79: 1 } }, { voter: bob, vp: 3, choice: { 57: 1 } }], {});
  expect(result.merkleData.claims[alice].tokens[token].amount).toBe("1428571428571428571");
  expect(result.merkleData.claims[bob].tokens[token].amount).toBe("8571428571428571429");
  expect(result.dust).toBe("1");
  expect(() => allocateSdFxs([{ gauge, amountWei: "11" }], fixture.proposal.choices, [], {})).toThrow("No usable voting power");
});
