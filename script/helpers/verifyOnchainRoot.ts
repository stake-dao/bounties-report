import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { VLCVX_DELEGATORS_MERKLE, VLCVX_NON_DELEGATORS_MERKLE, WEEK } from "../utils/constants";
import { getClient } from "../utils/getClients";
import { findMerkleMatchingRoot } from "../utils/merkle/findPreviousMerkle";
import { loadArtifact } from "../verify/invariants/artifact";
import type { ArtifactSpec, Violation } from "../verify/invariants/types";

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

// Ethereum comes first: its root is the last one submitted each week, so once it
// is active every other chain's root should have been submitted.
const VOTERS_CHAINS = [1, 10, 8453, 42161];

// Activation can cross Thursday 00:00 UTC. Only the active root identifies
// the claimable list, even if a newer candidate is already in the repository.
function findActiveProofs(spec: ArtifactSpec, activeRoot: string, period: number, reportsRoot: string): string {
  const { foundAt } = findMerkleMatchingRoot(period, spec.relPath, activeRoot, { reportsRoot, includeCurrent: true });
  if (!foundAt) throw new Error(`No proofs match active ${spec.target} root ${activeRoot}`);

  const violations: Violation[] = [];
  const artifact = loadArtifact(spec, foundAt, violations);
  if (violations.length || artifact?.declaredRoot !== activeRoot.toLowerCase()) {
    throw new Error(`Invalid proofs in ${foundAt}: ${violations[0]?.detail ?? "root mismatch"}`);
  }
  return foundAt;
}

const isPublished = (source: string, latest: string) =>
  existsSync(latest) && readFileSync(latest).equals(readFileSync(source));

export function resolveDelegatorPublication(activeRoot: string, period: number, reportsRoot = "bounties-reports") {
  const spec: ArtifactSpec = {
    target: "delegators", chainId: 1, distributor: VLCVX_DELEGATORS_MERKLE,
    relPath: "vlCVX/merkle_data_delegators.json",
  };
  const foundAt = findActiveProofs(spec, activeRoot, period, reportsRoot);
  const sourcePeriod = Number(path.basename(path.dirname(path.dirname(foundAt))));
  if (!Number.isSafeInteger(sourcePeriod) || sourcePeriod <= 0 || sourcePeriod % WEEK !== 0) {
    throw new Error(`Invalid delegator period in ${foundAt}`);
  }
  const skip = isPublished(foundAt, path.join(reportsRoot, "latest/vlCVX/vlcvx_merkle_delegators.json"));
  return { source: foundAt, period: sourcePeriod, skip };
}

export interface RootState {
  onchain: string;
  pendingRoot: string;
  pendingValidAt: bigint;
  now: number;
}

function voterPaths(chainId: number, period: number, reportsRoot = "bounties-reports") {
  const file = chainId === 1 ? "vlcvx_merkle.json" : `vlcvx_merkle_${chainId}.json`;
  return {
    relPath: `vlCVX/${file}`,
    candidate: path.join(reportsRoot, String(period), "vlCVX", file),
    latest: path.join(reportsRoot, "latest/vlCVX", file),
  };
}

/**
 * Decide what one chain publishes, from that chain's distributor alone.
 *
 * `source` is the list behind the active root, set only when `latest/` holds
 * something else. `status` describes this period's list, when there is one.
 */
export function resolveVoterPublication(
  chainId: number,
  state: RootState,
  period: number,
  reportsRoot = "bounties-reports",
) {
  const { candidate, latest, relPath } = voterPaths(chainId, period, reportsRoot);

  let source: string | undefined;
  if (state.onchain.toLowerCase() !== ZERO_ROOT) {
    const spec: ArtifactSpec = { target: "voters", chainId, distributor: VLCVX_NON_DELEGATORS_MERKLE, relPath };
    const active = findActiveProofs(spec, state.onchain, period, reportsRoot);
    if (!isPublished(active, latest)) source = active;
  }

  if (!existsSync(candidate)) return { source, latest };
  const { merkleRoot } = JSON.parse(readFileSync(candidate, "utf8")) as { merkleRoot?: string };
  if (!merkleRoot) throw new Error(`merkleRoot field missing in ${candidate}`);
  return { source, latest, ...classifyRootStatus({ ...state, source: merkleRoot }) };
}

/** Whether a list that is not active needs someone to act, rather than more time. */
export function needsAction(chainId: number, status: Status | undefined, mainnetActive: boolean): boolean {
  if (status === "READY" || status === "BLOCK") return true;
  return status === "WAITING" && chainId !== 1 && mainnetActive;
}

type Status = "OK" | "READY" | "PENDING" | "WAITING" | "BLOCK";

export function classifyRootStatus(input: RootState & { source: string }): { status: Status; reason?: string } {
  const source = input.source.toLowerCase();
  const onchain = input.onchain.toLowerCase();
  const pendingRoot = input.pendingRoot.toLowerCase();
  const rootMatches = source === onchain;
  const pendingMatches = source === pendingRoot && pendingRoot !== ZERO_ROOT;
  const hasPending = pendingRoot !== ZERO_ROOT;
  const timelockExpired = Number(input.pendingValidAt) <= input.now;

  if (rootMatches) return { status: "OK" };

  if (pendingMatches) {
    if (timelockExpired) {
      return {
        status: "READY",
        reason: "pending root matches source, timelock expired, but acceptRoot() has not been called",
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

async function readRootState(chainId: number): Promise<RootState> {
  const client = await getClient(chainId);
  const distributor = { address: VLCVX_NON_DELEGATORS_MERKLE, abi: URD_ABI } as const;
  const [onchain, pending] = await Promise.all([
    client.readContract({ ...distributor, functionName: "root" }) as Promise<`0x${string}`>,
    client.readContract({ ...distributor, functionName: "pendingRoot" }) as Promise<
      readonly [`0x${string}`, `0x${string}`, bigint]
    >,
  ]);
  return { onchain, pendingRoot: pending[0], pendingValidAt: pending[2], now: Math.floor(Date.now() / 1000) };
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

  console.log(`Resolving active vlCVX voter lists for period=${period}`);
  const publish: string[] = [];
  const problems: string[] = [];
  let mainnetActive = false;

  for (const chainId of VOTERS_CHAINS) {
    const { candidate, latest } = voterPaths(chainId, period);
    if (!existsSync(candidate) && !existsSync(latest)) continue;

    let result: ReturnType<typeof resolveVoterPublication>;
    try {
      const state = await readRootState(chainId);
      console.log(`chain=${chainId} active=${state.onchain} pending=${state.pendingRoot} validAt=${state.pendingValidAt} now=${state.now}`);
      result = resolveVoterPublication(chainId, state, period);
    } catch (e) {
      // A provider error can carry a keyed URL: log it, keep it out of the outputs.
      console.error(`[ERROR] chain=${chainId}:`, e);
      problems.push(`chain ${chainId}: root or proofs could not be checked, see the job log`);
      continue;
    }

    if (chainId === 1) mainnetActive = result.status === "OK";
    console.log(`[${result.status ?? "NO LIST THIS PERIOD"}] chain=${chainId} publish=${result.source ?? "nothing new"}`);

    if (result.source) publish.push(`${result.source}:${result.latest}`);
    if (needsAction(chainId, result.status, mainnetActive)) {
      problems.push(`chain ${chainId}: ${result.reason}`);
    } else if (result.reason) {
      console.log(`::warning::vlCVX voters list not active yet on chain ${chainId}: ${result.reason}`);
    }
  }

  emitOutput("publish", publish.join(" "));
  emitOutput("skip", String(publish.length === 0));
  // The workflow fails on these after publishing the chains that are active.
  emitOutput("problems", problems.join("; "));
  for (const problem of problems) console.error(`[ACTION NEEDED] ${problem}`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
