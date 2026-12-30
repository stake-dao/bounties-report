import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { VLCVX_DELEGATORS_MERKLE, WEEK } from "../utils/constants";
import { getClient } from "../utils/getClients";
import { findMerkleMatchingRoot } from "../utils/merkle/findPreviousMerkle";
import { loadArtifact } from "../verify/invariants/artifact";
import type { Violation } from "../verify/invariants/types";

const URD_ABI = [
  {
    name: "root",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    name: "pendingRoot",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "root", type: "bytes32" },
      { name: "ipfsHash", type: "bytes32" },
      { name: "validAt", type: "uint256" },
    ],
  },
] as const;

const ZERO_ROOT = "0x0000000000000000000000000000000000000000000000000000000000000000";

type Target = "delegators" | "voters";

interface FileSpec {
  path: string;
  chainId: number;
  distributor: `0x${string}`;
}

const VLCVX_VOTERS: Record<number, `0x${string}`> = {
  1: "0x000000006feeE0b7a0564Cd5CeB283e10347C4Db",
  10: "0x000000006feeE0b7a0564Cd5CeB283e10347C4Db",
  42161: "0x000000006feeE0b7a0564Cd5CeB283e10347C4Db",
  8453: "0x000000006feeE0b7a0564Cd5CeB283e10347C4Db",
};

// Activation can cross Thursday 00:00 UTC. Only the active root identifies
// the claimable list, even if a newer candidate is already in the repository.
export function resolveDelegatorPublication(activeRoot: string, period: number, reportsRoot = "bounties-reports") {
  const relPath = "vlCVX/merkle_data_delegators.json";
  const { foundAt } = findMerkleMatchingRoot(period, relPath, activeRoot, { reportsRoot, includeCurrent: true });
  if (!foundAt) throw new Error(`No delegator proofs match active root ${activeRoot}`);

  const violations: Violation[] = [];
  const artifact = loadArtifact(
    { target: "delegators", chainId: 1, distributor: VLCVX_DELEGATORS_MERKLE, relPath },
    foundAt, violations,
  );
  if (violations.length || artifact?.declaredRoot !== activeRoot.toLowerCase()) {
    throw new Error(`Invalid delegator proofs in ${foundAt}: ${violations[0]?.detail ?? "root mismatch"}`);
  }
  const sourcePeriod = Number(path.basename(path.dirname(path.dirname(foundAt))));
  if (!Number.isSafeInteger(sourcePeriod) || sourcePeriod <= 0 || sourcePeriod % WEEK !== 0) {
    throw new Error(`Invalid delegator period in ${foundAt}`);
  }
  const latest = path.join(reportsRoot, "latest/vlCVX/vlcvx_merkle_delegators.json");
  const skip = existsSync(latest) && readFileSync(latest).equals(readFileSync(foundAt));
  return { source: foundAt, period: sourcePeriod, skip };
}

function collectVoterFiles(period: number): FileSpec[] {
  const vlcvxDir = path.join("bounties-reports", String(period), "vlCVX");
  const files: FileSpec[] = [{
    path: path.join(vlcvxDir, "vlcvx_merkle.json"),
    chainId: 1,
    distributor: VLCVX_VOTERS[1],
  }];
  for (const chainId of [10, 42161, 8453]) {
    const p = path.join(vlcvxDir, `vlcvx_merkle_${chainId}.json`);
    if (existsSync(p)) {
      files.push({ path: p, chainId, distributor: VLCVX_VOTERS[chainId] });
    }
  }

  return files;
}

type Status = "OK" | "READY" | "PENDING" | "WAITING" | "BLOCK";

interface VerifyResult {
  status: Status;
  source: string;
  onchain: string;
  pendingRoot: string;
  pendingValidAt: bigint;
  now: number;
  reason?: string;
}

interface RootStatusInput {
  source: string;
  onchain: string;
  pendingRoot: string;
  pendingValidAt: bigint;
  now: number;
}

export function classifyRootStatus(input: RootStatusInput): Pick<VerifyResult, "status" | "reason"> {
  const source = input.source.toLowerCase();
  const onchain = input.onchain.toLowerCase();
  const pendingRoot = input.pendingRoot.toLowerCase();
  const rootMatches = source === onchain;
  const pendingMatches = source === pendingRoot && pendingRoot !== ZERO_ROOT;
  const hasPending = pendingRoot !== ZERO_ROOT;
  const timelockExpired = Number(input.pendingValidAt) <= input.now;

  if (rootMatches) {
    if (hasPending && !timelockExpired) {
      return {
        status: "PENDING",
        reason: `on-chain root matches but stale pending present validAt=${input.pendingValidAt} > now=${input.now}`,
      };
    }
    return { status: "OK" };
  }

  if (pendingMatches) {
    if (timelockExpired) {
      return {
        status: "READY",
        reason: "pending root matches source, timelock expired; acceptRoot() callable",
      };
    }

    return {
      status: "PENDING",
      reason: `pending root matches source, timelock validAt=${input.pendingValidAt} > now=${input.now}`,
    };
  }

  if (!hasPending) {
    return {
      status: "WAITING",
      reason: "no pending root on-chain yet; set-root has not been called for this period",
    };
  }

  return {
    status: "BLOCK",
    reason: "neither on-chain nor pending root matches source",
  };
}

async function verifyFile(spec: FileSpec): Promise<VerifyResult> {
  const raw = readFileSync(spec.path, "utf8");
  const data = JSON.parse(raw) as { merkleRoot?: string };
  if (!data.merkleRoot) {
    throw new Error(`merkleRoot field missing in ${spec.path}`);
  }
  const source = data.merkleRoot.toLowerCase();
  const client = await getClient(spec.chainId);

  const [onchain, pending] = await Promise.all([
    client.readContract({
      address: spec.distributor,
      abi: URD_ABI,
      functionName: "root",
    }) as Promise<`0x${string}`>,
    client.readContract({
      address: spec.distributor,
      abi: URD_ABI,
      functionName: "pendingRoot",
    }) as Promise<readonly [`0x${string}`, `0x${string}`, bigint]>,
  ]);

  const onchainLower = onchain.toLowerCase();
  const pendingRootLower = pending[0].toLowerCase();
  const pendingValidAt = pending[2];
  const now = Math.floor(Date.now() / 1000);
  const { status, reason } = classifyRootStatus({
    source,
    onchain: onchainLower,
    pendingRoot: pendingRootLower,
    pendingValidAt,
    now,
  });

  return {
    status,
    source,
    onchain: onchainLower,
    pendingRoot: pendingRootLower,
    pendingValidAt,
    now,
    reason,
  };
}

function emitOutput(key: string, value: string) {
  const out = process.env.GITHUB_OUTPUT;
  if (!out) return;
  appendFileSync(out, `${key}=${value}\n`);
}

function parseArg(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.findIndex((a) => a === `--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main() {
  const target = parseArg("target") as Target | undefined;
  const periodStr = parseArg("period");

  if (!target || !periodStr) {
    console.error(
      "Usage: verifyOnchainRoot --target <delegators|voters> --period <timestamp>",
    );
    process.exit(2);
  }
  if (!["delegators", "voters"].includes(target)) {
    console.error(`Unknown target: ${target}`);
    process.exit(2);
  }

  const period = Number(periodStr);
  if (!Number.isFinite(period) || period <= 0) {
    console.error(`Invalid period: ${periodStr}`);
    process.exit(2);
  }

  if (target === "delegators") {
    const client = await getClient(1);
    const root = await client.readContract({ address: VLCVX_DELEGATORS_MERKLE, abi: URD_ABI, functionName: "root" });
    const publication = resolveDelegatorPublication(root, period);
    console.log(`Active root ${root}: ${publication.source}, already published=${publication.skip}`);
    emitOutput("source", publication.source);
    emitOutput("period", String(publication.period));
    emitOutput("skip", String(publication.skip));
    return;
  }

  const files = collectVoterFiles(period);
  const missingMain = !existsSync(files[0].path);
  if (missingMain) {
    console.error(`Source file not found: ${files[0].path}`);
    process.exit(3);
  }

  console.log(`Verifying on-chain roots for target=${target} period=${period}`);
  let hasBlock = false;
  let hasPending = false;
  let hasWaiting = false;
  let hasReady = false;

  for (const f of files) {
    try {
      const res = await verifyFile(f);
      console.log(`[${res.status}] chain=${f.chainId} file=${f.path}`);
      console.log(`   source      : ${res.source}`);
      console.log(`   onchain root: ${res.onchain}`);
      console.log(`   pendingRoot : ${res.pendingRoot}`);
      console.log(`   validAt     : ${res.pendingValidAt} (now=${res.now})`);
      if (res.reason) {
        console.log(`   reason      : ${res.reason}`);
      }
      if (res.status === "BLOCK") hasBlock = true;
      if (res.status === "PENDING") hasPending = true;
      if (res.status === "WAITING") hasWaiting = true;
      if (res.status === "READY") hasReady = true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[ERROR] chain=${f.chainId} file=${f.path}: ${msg}`);
      hasBlock = true;
    }
  }

  if (hasBlock) {
    emitOutput("skip", "false");
    console.error("\nPublish blocked — see reasons above.");
    process.exit(1);
  }
  if (hasPending) {
    emitOutput("skip", "true");
    console.log("\nActive pending root timelock detected. Skipping publish.");
    return;
  }
  if (hasWaiting) {
    emitOutput("skip", "true");
    console.log("\nNo pending root on-chain yet (set-root not called). Skipping publish.");
    return;
  }
  emitOutput("skip", "false");
  if (hasReady) {
    console.log("\nPending root matches source and timelock expired. Proceeding with publish.");
    return;
  }
  console.log("\nAll on-chain roots match source and no active timelock. Safe to publish.");
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
