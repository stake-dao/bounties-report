import {
  keccak256,
  encodePacked,
  getAddress,
  pad,
} from "viem";
import * as fs from "fs";
import * as path from "path";
import { DelegatorData } from "./types";
import {
  AUTO_VOTER_DELEGATION_ADDRESS,
  DELEGATION_ADDRESS,
  DELEGATE_REGISTRY,
  DELEGATE_REGISTRY_CREATION_BLOCK_ETH,
  DELEGATE_REGISTRY_CREATION_BLOCK_BASE,
  SPACE_TO_CHAIN_ID,
} from "./constants";
import { createBlockchainExplorerUtils } from "./explorerUtils";
import { getClient } from "./getClients";
import * as parquet from "parquetjs";
import { formatBytes32String } from "ethers/lib/utils";

const DATA_DIR = path.join(__dirname, "../../data");
const DELEGATIONS_DIR = path.join(DATA_DIR, "delegations");

function getDelegationsFilePath(
  chainId: string,
  delegationAddress: string
): string {
  return path.join(DELEGATIONS_DIR, chainId, `${delegationAddress}.parquet`);
}

const setDelegateSignature = "SetDelegate(address,bytes32,address)";
const setDelegateHash = keccak256(
  encodePacked(["string"], [setDelegateSignature])
);

const clearDelegateSignature = "ClearDelegate(address,bytes32,address)";
const clearDelegateHash = keccak256(
  encodePacked(["string"], [clearDelegateSignature])
);

export const fetchAllDelegators = async (
  chainId: string,
  delegationAddresses: string[]
) => {
  if (chainId !== "1" && chainId !== "8453") throw new Error(`Unsupported delegation chain ${chainId}`);
  const startBlock = chainId === "1" ? DELEGATE_REGISTRY_CREATION_BLOCK_ETH : DELEGATE_REGISTRY_CREATION_BLOCK_BASE;
  const explorerUtils = createBlockchainExplorerUtils();
  const client = await getClient(Number(chainId));
  const block = await client.getBlock({ blockTag: "finalized" });
  const endBlock = Number(block.number);
  const endBlockTimestamp = Number(block.timestamp);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(endBlock) || endBlock < startBlock || !Number.isSafeInteger(endBlockTimestamp) ||
      endBlockTimestamp > now || endBlockTimestamp < now - 3600) {
    throw new Error(`Invalid or stale finalized block ${endBlock} at ${endBlockTimestamp} on chain ${chainId}`);
  }

  for (const delegationAddress of delegationAddresses) {
    const newDelegators = await fetchDelegatorsForAddress(
      chainId,
      delegationAddress,
      explorerUtils,
      startBlock,
      endBlock
    );

    // Ensure directory exists before trying to read file
    const filePath = getDelegationsFilePath(chainId, delegationAddress);
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    
    const oldDelegators = await readParquetFile(filePath);

    // Remove EndBlock entries from both arrays
    const filteredOldDelegators = oldDelegators.filter(d => d.event !== "EndBlock");
    const filteredNewDelegators = newDelegators.filter(d => d.event !== "EndBlock");

    // Merge the filtered delegators
    const delegators = [...filteredOldDelegators, ...filteredNewDelegators];

    // Sort by block number to ensure chronological order
    delegators.sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber));

    // Add new EndBlock entry
    delegators.push({
      event: "EndBlock",
      user: "",
      spaceId: "",
      timestamp: endBlockTimestamp,
      blockNumber: endBlock,
    });

    // Store the merged results
    await storeDelegatorsAsParquet(chainId, delegationAddress, delegators);
  }
  return block.number;
};

export const DELEGATION_TARGETS = [DELEGATION_ADDRESS, AUTO_VOTER_DELEGATION_ADDRESS];

/** A published pair must prove the same scan boundary even when neither wallet emitted logs. */
export async function checkDelegationPair(chainId: string, requiredTimestamp: number) {
  if (chainId !== "1" && chainId !== "8453") throw new Error(`Unsupported delegation chain ${chainId}`);
  if (!Number.isSafeInteger(requiredTimestamp) || requiredTimestamp <= 0) throw new Error("Invalid coverage timestamp");
  const checkpoints = await Promise.all(DELEGATION_TARGETS.map(async address => {
    const file = getDelegationsFilePath(chainId, address);
    const rows = await readParquetFile(file);
    const last = rows[rows.length - 1];
    const block = Number(last?.blockNumber);
    const timestamp = Number(last?.timestamp);
    if (last?.event !== "EndBlock" || rows.filter(row => row.event === "EndBlock").length !== 1 ||
        !Number.isSafeInteger(block) || block <= 0 || !Number.isSafeInteger(timestamp) || timestamp > Date.now() / 1000) {
      throw new Error(`Invalid EndBlock in ${file}`);
    }
    if (timestamp < requiredTimestamp) {
      throw new Error(`Stale delegation cache ${file}: block ${block} covers ${timestamp}, need ${requiredTimestamp}. Refresh chain ${chainId}.`);
    }
    return { block, timestamp };
  }));
  const [stakeDao, autoVoter] = checkpoints;
  if (stakeDao.block !== autoVoter.block || stakeDao.timestamp !== autoVoter.timestamp) {
    throw new Error(`Mismatched delegation checkpoints on chain ${chainId}: ${JSON.stringify(checkpoints)}`);
  }
  console.log(`Chain ${chainId}: Stake DAO and AutoVoter cover block ${stakeDao.block} (${new Date(stakeDao.timestamp * 1000).toISOString()})`);
  return stakeDao;
}

/**
 * A parquet cache carries an `EndBlock` checkpoint row, written after a scan
 * completes; its timestamp is the scan's coverage. A cache that does not reach
 * the requested period would silently renormalize the delegators split (the
 * found delegators absorb the missing ones' share) without breaking any total,
 * so consumers refuse it. Caches written before the checkpoint carried a
 * timestamp fall back to the newest event's timestamp, which is a lower bound
 * on coverage: enough to prove coverage when it is after the request.
 */
function assertCacheCovers(
  delegators: DelegatorData[],
  requested: number,
  file: string
): void {
  const checkpoint = [...delegators].reverse().find((d) => d.event === "EndBlock");
  const checkpointTs = checkpoint ? Number(checkpoint.timestamp) : 0;
  const lastEventTs = delegators.reduce(
    (max, d) => (d.event === "EndBlock" ? max : Math.max(max, Number(d.timestamp))),
    0
  );
  const coverage = checkpointTs > 0 ? checkpointTs : lastEventTs;
  if (coverage >= requested) return;
  const iso = (ts: number) => new Date(ts * 1000).toISOString();
  throw new Error(
    `Delegation cache ${file} only covers ${iso(coverage)} (block ` +
      `${checkpoint?.blockNumber ?? 0}, ` +
      `${checkpointTs > 0 ? "scan checkpoint" : "newest event; no checkpoint timestamp yet"}` +
      `), before the requested ${iso(requested)}. A missed delegation event ` +
      `would silently renormalize the delegators split. Run the indexer ` +
      `(make -f automation/indexer.mk get-delegators) and retry.`
  );
}

export const processAllDelegators = async (
  space: string,
  currentPeriodTimestamp: number,
  delegationAddress: string
) => {
  const spaceBytes32 = formatBytes32String(space);

  // First get the cached file for the delegation address
  const existingFile = getDelegationsFilePath(
    SPACE_TO_CHAIN_ID[space],
    delegationAddress
  );
  if (!fs.existsSync(existingFile)) {
    throw new Error(`No existing file found for ${delegationAddress}.`);
  }

  // Read the Parquet file and store its contents
  const delegators = await readParquetFile(existingFile);
  assertCacheCovers(delegators, currentPeriodTimestamp, existingFile);

  // Filter by space and timestamp
  const filteredByTimestamp = delegators.filter(
    (d) =>
      d.spaceId.toLowerCase() === spaceBytes32.toLowerCase() &&
      d.timestamp <= currentPeriodTimestamp
  );

  let usersEvents: { [key: string]: string[] } = {};

  // Retrieve all events for each user
  for (const delegator of filteredByTimestamp) {
    if (!usersEvents[delegator.user]) {
      usersEvents[delegator.user] = [];
    }
    usersEvents[delegator.user].push(delegator.event);
  }

  let filteredDelegators: DelegatorData[] = [];
  // Drop users whose latest event is "Clear"
  for (const [user, events] of Object.entries(usersEvents)) {
    if (events[events.length - 1] !== "Clear") {
      filteredDelegators.push(
        filteredByTimestamp.find((d) => d.user === user)!
      );
    }
  }
  // Return as a list of addresses
  return filteredDelegators.map((d) => d.user);
};

async function fetchDelegatorsForAddress(
  chainId: string,
  delegationAddress: string,
  explorerUtils: any,
  startBlock: number,
  endBlock: number
): Promise<DelegatorData[]> {
  const delegators: DelegatorData[] = [];
  const paddedDelegationAddress = pad(delegationAddress as `0x${string}`, {
    size: 32,
  }).toLowerCase();

  const latestProcessedBlock = await getLatestProcessedBlock(chainId, delegationAddress);
  if (!Number.isSafeInteger(latestProcessedBlock) || latestProcessedBlock > endBlock) {
    throw new Error(`Cannot advance delegation checkpoint from ${latestProcessedBlock} to ${endBlock}`);
  }

  const fetchStartBlock = Math.max(startBlock, latestProcessedBlock + 1);

  console.log("Start block", fetchStartBlock);

  // Reduced chunk size to minimize impact of API failures
  const chunkSize = 50_000;

  for (
    let currentBlock = fetchStartBlock;
    currentBlock <= endBlock;
    currentBlock += chunkSize
  ) {
    const chunkEndBlock = Math.min(currentBlock + chunkSize - 1, endBlock);

    const logs = await fetchLogs(
      explorerUtils,
      currentBlock,
      chunkEndBlock,
      paddedDelegationAddress,
      Number(chainId)
    );

    for (const log of logs) {
      delegators.push(parseDelegatorData(log));
    }
  }

  return delegators;
}

async function getLatestProcessedBlock(
  chainId: string,
  delegationAddress: string
): Promise<number> {
  const existingFile = getDelegationsFilePath(chainId, delegationAddress);


  if (!fs.existsSync(existingFile)) {
    console.warn(
      `No existing file found for ${delegationAddress}. Starting from block 0.`
    );
    return 0;
  }

  const delegators = await readParquetFile(existingFile);
  return Number(delegators[delegators.length - 1].blockNumber);
}

async function fetchLogs(
  explorerUtils: any,
  startBlock: number,
  endBlock: number,
  paddedDelegationAddress: string,
  chainId: number
) {
  // The explorer owns retries and the request budget. A terminal failure must
  // propagate before fetchAllDelegators can write its EndBlock checkpoint.
  const setDelegateLogs = await explorerUtils.getLogsByAddressAndTopics(
    getAddress(DELEGATE_REGISTRY), startBlock, endBlock,
    { "0": setDelegateHash, "3": paddedDelegationAddress }, chainId
  );
  const clearDelegateLogs = await explorerUtils.getLogsByAddressAndTopics(
    getAddress(DELEGATE_REGISTRY), startBlock, endBlock,
    { "0": clearDelegateHash, "3": paddedDelegationAddress }, chainId
  );
  if (!Array.isArray(setDelegateLogs?.result) || !Array.isArray(clearDelegateLogs?.result)) {
    throw new Error("Invalid delegation logs response");
  }
  // Chain order, so that the last row kept for a wallet is its last event.
  // The explorer writes position 0 as "0x".
  const position = (log: any) => {
    const located =
      typeof log.blockNumber === "string" && log.blockNumber !== "" &&
      typeof log.logIndex === "string" && /^0x[0-9a-f]*$/i.test(log.logIndex);
    const at = located ? [Number(log.blockNumber), Number(log.logIndex === "0x" ? 0 : log.logIndex)] : [];
    if (!located || !at.every(Number.isSafeInteger)) throw new Error("Delegation log without a block position");
    return at;
  };
  const results = [...setDelegateLogs.result, ...clearDelegateLogs.result]
    .map(log => ({ log, at: position(log) }))
    .sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1])
    .map(({ log }) => log);
  console.log(`  Chunk ${startBlock}-${endBlock}: ${results.length} logs found`);
  return results;
}

function parseDelegatorData(log: any): DelegatorData {
  const event = log.topics[0];
  const paddedDelegator = log.topics[1];
  const spaceId = log.topics[2];
  const delegator = getAddress("0x" + paddedDelegator.slice(-40));

  return {
    event: event === setDelegateHash ? "Set" : "Clear",
    user: delegator.toLowerCase(),
    spaceId: spaceId.toLowerCase(),
    timestamp: Number(log.timeStamp),
    blockNumber: Number(log.blockNumber),
  };
}

async function storeDelegatorsAsParquet(
  chainId: string,
  delegationAddress: string,
  newDelegators: DelegatorData[]
) {
  const filePath = getDelegationsFilePath(chainId, delegationAddress);
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });

  const schema = new parquet.ParquetSchema({
    event: { type: "UTF8" },
    user: { type: "UTF8" },
    spaceId: { type: "UTF8" },
    timestamp: { type: "INT64" },
    blockNumber: { type: "INT64" },
  });

  let existingDelegators: DelegatorData[] = [];
  if (fs.existsSync(filePath)) {
    await readParquetFile(filePath);
  }

  // Remove existing EndBlock entry if present
  existingDelegators = existingDelegators.filter((d) => d.event !== "EndBlock");

  // Merge existing and new delegators, ensuring no duplicates
  const mergedDelegators = [...existingDelegators];
  for (const newDelegator of newDelegators) {
    if (newDelegator.event !== "EndBlock") {
      const existingIndex = mergedDelegators.findIndex(
        (d) =>
          BigInt(d.blockNumber) === BigInt(newDelegator.blockNumber) &&
          d.user === newDelegator.user &&
          d.spaceId === newDelegator.spaceId
      );
      if (existingIndex === -1) {
        mergedDelegators.push(newDelegator);
      } else {
        mergedDelegators[existingIndex] = newDelegator;
      }
    }
  }

  // Sort by blockNumber to ensure chronological order
  mergedDelegators.sort((a, b) => {
    const blockA = BigInt(a.blockNumber);
    const blockB = BigInt(b.blockNumber);
    if (blockA < blockB) return -1;
    if (blockA > blockB) return 1;
    return 0;
  });

  // Add the new EndBlock entry
  const endBlockEntry = newDelegators.find((d) => d.event === "EndBlock");
  if (endBlockEntry) {
    mergedDelegators.push(endBlockEntry);
  }

  // Write the merged data to a new file
  const writer = await parquet.ParquetWriter.openFile(schema, filePath);
  for (const delegator of mergedDelegators) {
    await writer.appendRow({
      event: delegator.event,
      user: delegator.user,
      spaceId: delegator.spaceId,
      timestamp: delegator.timestamp,
      blockNumber: delegator.blockNumber,
    });
  }
  await writer.close();

  console.log(
    `Stored ${newDelegators.length} delegators for ${delegationAddress} in ${filePath}`
  );
}

async function readParquetFile(filePath: string) {
  // Check if file exists first
  if (!fs.existsSync(filePath)) {
    return [];
  }

  try {
    const hyparquet = await import("hyparquet");

    let data: any[] = [];
    await hyparquet.parquetRead({
      file: await hyparquet.asyncBufferFromFile(filePath),
      rowFormat: "object",
      onComplete: (result: any[]) => {
        data = result;
      },
    });
    return data;
  } catch (error) {
    console.error(`Error reading Parquet file ${filePath}:`, error);
    throw error;
  }
}
