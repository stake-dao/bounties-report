import request, { gql } from "graphql-request";
import pLimit from "p-limit";
import { hashTypedData, type PublicClient } from "viem";
import { isDeepStrictEqual } from "node:util";
import { SDCRV_SPACE, SNAPSHOT_ENDPOINT, getClient } from "./constants";
import { getBlockNumberByTimestamp } from "./chainUtils";
import { getSdCrvBallots, postScoresWithRetry } from "./snapshot";
import { getSdCrvAutoVoteRegistrations, type SdCrvAutoRegistration } from "./sdCrvAutoVoteArchive";
import { reconcileSdCrvAutoVote } from "./sdCrvAutoVoteReconciliation";
import type { Proposal } from "./types";

interface BotBallot {
  id?: string;
  created?: number;
  choice: Record<string, number>;
}

const settingsTypes = {
  Space: [
    { name: "from", type: "address" }, { name: "space", type: "string" },
    { name: "timestamp", type: "uint64" }, { name: "settings", type: "string" },
  ],
} as const;

async function checkSettingsMessage(
  row: { id: string; ipfs: string }, proposalStrategies: Proposal["strategies"],
) {
  if (!row.id || !/^[a-zA-Z0-9]+$/.test(row.ipfs ?? "")) throw new Error("Missing Snapshot settings message");
  const response = await fetch(`https://ipfs.snapshot.box/ipfs/${row.ipfs}`, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Cannot read historical Snapshot settings ${row.id}: HTTP ${response.status}`);
  const { data } = await response.json();
  const message = data?.message;
  // The Hub id is the EIP-712 digest. Bind the actual settings string from IPFS
  // to that id before trusting it to classify an update as cosmetic.
  if (message?.space !== SDCRV_SPACE || typeof message.settings !== "string" ||
      hashTypedData({ domain: data.domain, primaryType: "Space", types: settingsTypes, message }) !== row.id) {
    throw new Error(`Unverified sdCRV settings message ${row.id}`);
  }
  const settings = JSON.parse(message.settings);
  if (settings?.network !== "1" || !Array.isArray(settings.strategies)) {
    throw new Error(`Cannot determine sdCRV scoring settings at ${row.id}`);
  }
  // Mirror the fields requested by the bot; strategy order and nested params matter.
  const scoring = settings.strategies.map(({ name, network, params }: Proposal["strategies"][number]) =>
    ({ name, network: network ?? settings.network, params }));
  const baseline = proposalStrategies.map(({ name, network, params }) => ({ name, network: network ?? "1", params }));
  if (!isDeepStrictEqual(scoring, baseline)) {
    throw new Error(`Snapshot scoring strategies changed before the sdCRV ballot (${row.id})`);
  }
}

export async function getScoringStrategies(proposalId: string, ballotId: string) {
  // The bot used the space settings at collection time, while the report stores
  // the strategies on the proposal. Establish that these were the same version.
  const records = await request(SNAPSHOT_ENDPOINT, gql`
    query VoteHistory($space: String!, $proposal: String!, $ballot: String!) {
      settings: proposal(id: $proposal) { network strategies { name params network } }
      proposal: messages(first: 1, where: { space: $space, id: $proposal, type: "proposal" }) { mci }
      ballot: messages(first: 1, where: { space: $space, id: $ballot, type: "vote" }) { mci }
    }`, { space: SDCRV_SPACE, proposal: proposalId, ballot: ballotId });
  const strategies: Proposal["strategies"] = records.settings?.strategies;
  if (records.settings?.network !== "1" || !Array.isArray(strategies) || !strategies.length) {
    throw new Error("Incomplete historical sdCRV scoring strategies");
  }
  const start = records.proposal?.[0]?.mci;
  const end = records.ballot?.[0]?.mci;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end) {
    throw new Error("Cannot verify the sdCRV proposal and ballot in Snapshot history");
  }
  let cursor = start;
  while (true) {
    const result = await request(SNAPSHOT_ENDPOINT, gql`
      query ScoringSettings($space: String!, $start: Int!, $end: Int!) {
        messages(first: 100, orderBy: "mci", orderDirection: asc,
          where: { space: $space, type: "settings", mci_gt: $start, mci_lt: $end }) { id ipfs mci }
      }`, { space: SDCRV_SPACE, start: cursor, end });
    if (!Array.isArray(result.messages)) throw new Error("Missing sdCRV settings history");
    for (const row of result.messages) {
      if (!Number.isSafeInteger(row.mci) || row.mci <= cursor || row.mci >= end) {
        throw new Error("Invalid sdCRV settings history");
      }
      await checkSettingsMessage(row, strategies);
      cursor = row.mci;
    }
    if (result.messages.length < 100) break;
  }
  return strategies;
}

async function blockAtOrBefore(client: PublicClient, timestamp: number): Promise<bigint> {
  const height = await getBlockNumberByTimestamp(timestamp, "before", 1);
  if (!Number.isSafeInteger(height) || height < 1) throw new Error("Invalid Ethereum block height");
  const estimate = BigInt(height);
  const block = await client.getBlock({ blockNumber: estimate });
  // The fallback timestamp service returns the nearest block in either direction.
  const after = block.timestamp > BigInt(timestamp);
  const neighbor = await client.getBlock({ blockNumber: after ? estimate - 1n : estimate + 1n });
  if (after === (neighbor.timestamp > BigInt(timestamp))) {
    throw new Error(`Cannot bracket Ethereum timestamp ${timestamp}`);
  }
  return after ? estimate - 1n : estimate;
}

function registrationWeights(registration: SdCrvAutoRegistration, gauges: ReadonlyMap<string, number>) {
  if (registration.gauges.length !== registration.weights.length) throw new Error("Invalid sdCRV registration");
  const totalWeight = Number(registration.weights.reduce((sum, weight) => sum + weight, 0n));
  const weightedChoices: [number, number][] = [];
  for (const [i, gauge] of registration.gauges.entries()) {
    const index = gauges.get(gauge.slice(0, 17).toLowerCase());
    if (index !== undefined) weightedChoices.push([index, Number(registration.weights[i])]);
  }
  return { weightedChoices, totalWeight };
}

async function getIndividualVotingPower(proposal: Proposal, voter: string) {
  const { data } = await postScoresWithRetry<{ result?: { scores: Record<string, number>[] } }>({
    params: { network: "1", snapshot: Number(proposal.snapshot), strategies: proposal.strategies,
      space: SDCRV_SPACE, addresses: [voter] },
  });
  const scores = data.result?.scores;
  if (!Array.isArray(scores) || scores.length !== proposal.strategies.length) throw new Error("Incomplete sdCRV strategy scores");
  let total = 0;
  for (const score of scores) {
    for (const [address, amount] of Object.entries(score)) {
      if (address.toLowerCase() !== voter) continue;
      if (!Number.isFinite(amount) || amount < 0) throw new Error("Invalid sdCRV strategy score");
      total += amount;
    }
  }
  if (!Number.isFinite(total)) throw new Error("Invalid sdCRV voting power");
  return total;
}

export async function reconstructSdCrvAutoVote(
  proposal: Proposal,
  ballot: BotBallot,
  snapshotVoters: ReadonlySet<string>
) {
  const accepted = ballot.created;
  const opened = Math.max(proposal.created, proposal.start);
  if (!proposal.id || !ballot.id || !Number.isSafeInteger(proposal.created) ||
      !Number.isSafeInteger(opened) || !Number.isSafeInteger(proposal.end) ||
      typeof accepted !== "number" || !Number.isSafeInteger(accepted) ||
      accepted < opened || accepted > proposal.end || proposal.space?.id !== SDCRV_SPACE ||
      !/^\d+$/.test(proposal.snapshot) || !Number.isSafeInteger(Number(proposal.snapshot))) {
    throw new Error("Incomplete historical data for sdCRV auto-vote");
  }

  // Earlier sdCRV ballots used a different calculation under the same strategy
  // name (snapshot-labs/snapshot-strategies#1734, merged May 20, 2025).
  if (proposal.created < Date.UTC(2025, 4, 21) / 1000) {
    throw new Error("sdCRV ballots before May 21, 2025 require the original scoring implementation");
  }
  const strategies = await getScoringStrategies(proposal.id, ballot.id);
  const client = await getClient(1);
  const [creationBlock, voteBlock] = await Promise.all([
    blockAtOrBefore(client, proposal.created),
    blockAtOrBefore(client, accepted),
  ]);
  const [accounts, zeroPowerBallots] = await Promise.all([
    getSdCrvAutoVoteRegistrations(client, creationBlock, voteBlock),
    getSdCrvBallots(proposal.id, "zero"),
  ]);

  const directVoters = new Set(snapshotVoters);
  for (const { voter } of zeroPowerBallots) {
    const address = voter.toLowerCase();
    if (directVoters.has(address)) throw new Error("Conflicting accepted sdCRV ballots for " + address);
    directVoters.add(address);
  }

  // Match the original producer's 17-character prefixes and Unicode ellipsis.
  const gauges = new Map<string, number>();
  for (const [i, label] of proposal.choices.entries()) {
    const start = label.lastIndexOf(" - ");
    const end = label.lastIndexOf("…");
    if (start >= 0 && end > start) gauges.set(label.slice(start + 3, end).toLowerCase(), i + 1);
  }

  const scoringProposal = { ...proposal, strategies };
  const limit = pLimit(3);
  const rows = await Promise.all(accounts.map(({ voter, registration }) => limit(async () => {
    if (registration.killed || registration.user.toLowerCase() !== voter) return;
    const weights = registrationWeights(registration, gauges);
    if (!weights.weightedChoices.some(([, weight]) => weight > 0)) return;
    // Delegation scores depend on the requested addresses. The bot scores each voter separately.
    const vp = await getIndividualVotingPower(scoringProposal, voter);
    return { voter, vp, direct: directVoters.has(voter), ...weights };
  })));
  const candidates = rows.filter(row => row !== undefined);
  return reconcileSdCrvAutoVote(ballot.choice, candidates);
}
