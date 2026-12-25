import { FRAXTAL_SD_FXS, SDFXS_UNIVERSAL_MERKLE } from "../utils/constants";
import { getClient } from "../utils/getClients";

export interface SdFXSTransferResult {
  amount: bigint;
  blockNumber: number;
  txHashes: string[];
  fromBlock: number;
  toBlock: number;
  transfers: { transactionHash: string; logIndex: number; blockNumber: number; amount: string }[];
}

// Fraxtal free tier has a 10,000 block limit per request
const FRAXTAL_BLOCK_CHUNK_SIZE = 9_000;

/** Inclusive, explicitly pinned funding window. Never extends a historical scan to head. */
export async function getSdFXSTransfersOnFraxtal(range: { fromBlock: number; toBlock: number }): Promise<SdFXSTransferResult> {
  const { fromBlock: startBlock, toBlock: endBlock } = range;
  if (!Number.isSafeInteger(startBlock) || !Number.isSafeInteger(endBlock) || startBlock <= 0 || endBlock < startBlock) {
    throw new Error("Invalid pinned Fraxtal block range");
  }
  // Create Fraxtal client using getClient for automatic RPC selection
  const fraxtalClient = await getClient(252);
  if (await fraxtalClient.getChainId() !== 252) throw new Error("sdFXS transfers require Fraxtal");

  console.log(`Fetching sdFXS transfers on Fraxtal from block ${startBlock} to ${endBlock}`);

  // Fetch logs in chunks to avoid RPC block range limits
  const allLogs: any[] = [];

  for (
    let currentBlock = startBlock;
    currentBlock <= endBlock;
    currentBlock += FRAXTAL_BLOCK_CHUNK_SIZE
  ) {
    const chunkEndBlock = Math.min(currentBlock + FRAXTAL_BLOCK_CHUNK_SIZE - 1, endBlock);

    console.log(`  Fetching chunk: blocks ${currentBlock} to ${chunkEndBlock}`);

    const logs = await fraxtalClient.getLogs({
      address: FRAXTAL_SD_FXS as `0x${string}`,
      event: {
        type: 'event',
        name: 'Transfer',
        inputs: [
          { type: 'address', indexed: true, name: 'from' },
          { type: 'address', indexed: true, name: 'to' },
          { type: 'uint256', indexed: false, name: 'value' }
        ]
      },
      fromBlock: BigInt(currentBlock),
      toBlock: BigInt(chunkEndBlock),
      args: {
        to: SDFXS_UNIVERSAL_MERKLE as `0x${string}`
      }
    });

    allLogs.push(...logs);
  }

  const logs = allLogs;

  // Process logs to calculate total amount
  let totalAmount = 0n;
  const txHashes: string[] = [];
  let latestBlockNumber = 0;
  const transfers: SdFXSTransferResult["transfers"] = [];
  const seen = new Set<string>();

  for (const log of logs) {
    if (log.removed || !log.transactionHash || log.logIndex == null || log.blockNumber == null || log.args?.value === undefined) {
      throw new Error("Incomplete or removed sdFXS transfer log");
    }
    if (log.blockNumber < BigInt(startBlock) || log.blockNumber > BigInt(endBlock)) throw new Error("sdFXS transfer outside pinned range");
    const key = `${log.transactionHash}:${log.logIndex}`;
    if (seen.has(key)) throw new Error("Duplicate sdFXS transfer log");
    seen.add(key);
    transfers.push({ transactionHash: log.transactionHash, logIndex: log.logIndex, blockNumber: Number(log.blockNumber), amount: log.args.value.toString() });
    if (log.args && 'value' in log.args) {
      totalAmount += log.args.value as bigint;
    }

    const blockNumber = Number(log.blockNumber);
    if (blockNumber > latestBlockNumber) {
      latestBlockNumber = blockNumber;
    }

    // Add unique transaction hashes
    if (log.transactionHash && !txHashes.includes(log.transactionHash)) {
      txHashes.push(log.transactionHash);
    }
  }

  console.log(`Found ${logs.length} sdFXS transfers totaling ${totalAmount.toString()} wei`);
  console.log(`Transaction hashes: ${txHashes.join(", ")}`);

  return {
    amount: totalAmount,
    blockNumber: latestBlockNumber,
    txHashes,
    fromBlock: startBlock,
    toBlock: endBlock,
    transfers,
  };
}
