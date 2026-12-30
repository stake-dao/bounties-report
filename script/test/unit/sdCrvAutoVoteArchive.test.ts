import { describe, expect, it, vi } from "vitest";
import { zeroAddress } from "viem";
import { AUTO_VOTER_DELEGATION_ADDRESS, SDCRV_SPACE } from "../../utils/constants";
import { getSdCrvAutoVoteRegistrations as registrations } from "../../utils/sdCrvAutoVoteArchive";

const user = "0x" + "ab".repeat(20);
const outsider = "0x" + "cd".repeat(20);
const prefs = { user, gauges: [], weights: [], killed: false };

function provider() {
  const multicall = vi.fn().mockResolvedValueOnce([[outsider, false], [user, false]]);
  const readContract = vi.fn().mockResolvedValue(2n);
  return { client: { multicall, readContract } as unknown as Parameters<typeof registrations>[0], multicall, readContract };
}

describe("sdCRV archive eligibility and preferences", () => {
  it("only requests preferences for wallets delegated at the snapshot block", async () => {
    const { client, multicall, readContract } = provider();
    multicall.mockResolvedValueOnce([zeroAddress, AUTO_VOTER_DELEGATION_ADDRESS]).mockResolvedValueOnce([prefs]);
    expect(await registrations(client, 123n, 150n)).toEqual([{ voter: user, registration: prefs }]);
    expect(readContract.mock.calls[0][0]).toMatchObject({ blockNumber: 150n });
    expect(multicall.mock.calls[1][0]).toMatchObject({ blockNumber: 123n, allowFailure: false,
      contracts: [outsider, user].map(voter => ({ functionName: "delegation", args: [voter, expect.any(String)] })) });
    expect(multicall.mock.calls[2][0]).toMatchObject({ blockNumber: 150n, allowFailure: false,
      contracts: [{ functionName: "get", args: [user, SDCRV_SPACE] }] });
  });

  it("does not fetch or score ineligible registrations", async () => {
    const { client, multicall } = provider();
    multicall.mockResolvedValueOnce([zeroAddress, zeroAddress]);
    expect(await registrations(client, 123n, 150n)).toEqual([]);
    expect(multicall).toHaveBeenCalledTimes(2);
  });

  it("rejects incomplete archival responses instead of dropping a wallet", async () => {
    const { client, multicall } = provider();
    multicall.mockResolvedValueOnce([zeroAddress]);
    await expect(registrations(client, 123n, 150n)).rejects.toThrow("Incomplete sdCRV delegation");
    const other = provider();
    other.multicall.mockResolvedValueOnce([zeroAddress, AUTO_VOTER_DELEGATION_ADDRESS]).mockResolvedValueOnce([]);
    await expect(registrations(other.client, 123n, 150n)).rejects.toThrow("Incomplete sdCRV preferences");
  });
});
