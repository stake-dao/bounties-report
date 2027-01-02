import {
  getAddress,
  decodeAbiParameters,
  encodePacked,
  keccak256,
  pad,
} from "viem";
import { createBlockchainExplorerUtils } from "../utils/explorerUtils";
import { ALL_MIGHT_V2, SCRVUSD, VLCVX_DELEGATORS_MERKLE } from "../utils/constants";

export type ScrvUsdTransfer = {
  txHash: string;
  amount: bigint;
};

async function readSCRVUsd(event: string, topics: Record<string, string>, minBlock: number, maxBlock: number) {
  const response = await createBlockchainExplorerUtils().getLogsByAddressesAndTopics(
    [getAddress(SCRVUSD)],
    minBlock,
    maxBlock,
    {
      "0": keccak256(encodePacked(["string"], [event])),
      ...topics,
      "2": pad(VLCVX_DELEGATORS_MERKLE as `0x${string}`, { size: 32 }).toLowerCase(),
    },
    1
  );

  let totalAmount = 0n;
  let latestBlockNumber = 0;
  const txHashes: string[] = [];
  const perTx = new Map<string, bigint>();

  for (const transfer of response.result) {
    // The amount is the last word of both events: a Transfer's value, a Deposit's shares.
    const [amount] = decodeAbiParameters([{ type: "uint256" }], `0x${transfer.data.slice(-64)}`);
    totalAmount += BigInt(amount);

    const blockNumber = parseInt(transfer.blockNumber, 16);
    if (blockNumber > latestBlockNumber) {
      latestBlockNumber = blockNumber;
    }

    // Add transaction hash to the array if it doesn't already exist
    if (!txHashes.includes(transfer.transactionHash)) {
      txHashes.push(transfer.transactionHash);
    }
    perTx.set(
      transfer.transactionHash,
      (perTx.get(transfer.transactionHash) ?? 0n) + BigInt(amount)
    );
  }

  const transfers: ScrvUsdTransfer[] = txHashes.map((txHash) => ({
    txHash,
    amount: perTx.get(txHash) ?? 0n,
  }));

  return {
    amount: totalAmount,
    blockNumber: latestBlockNumber,
    txHashes,
    transfers,
  };
}

/** Every sCRVUSD transfer to the delegators distributor in the block range, whoever sent it. */
export const getSCRVUsdTransfer = (minBlock: number, maxBlock: number) =>
  readSCRVUsd("Transfer(address,address,uint256)", {}, minBlock, maxBlock);

/**
 * The deposits our automation made for the delegators in the block range: the only sCRVUSD the Tuesday split pays.
 * AllMight makes each one, so other transfers to the distributor never enter the pot.
 *
 * An empty range is a legitimate result, not an error: a week can distribute a
 * carried-over half with no fresh deposit at all. Callers that require money
 * to have arrived check the total themselves.
 */
export const getDelegatorDeposits = (minBlock: number, maxBlock: number) =>
  readSCRVUsd("Deposit(address,address,uint256,uint256)",
    { "1": pad(ALL_MIGHT_V2 as `0x${string}`, { size: 32 }).toLowerCase() }, minBlock, maxBlock);
