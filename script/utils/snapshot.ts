import request, { gql } from "graphql-request";
import { SDCRV_SPACE, SDFXN_SPACE, SNAPSHOT_ENDPOINT, WEEK } from "./constants";
import axios from "axios";
import { orderBy } from "lodash";
import { Proposal, Delegation, Strategy, Vote } from "./types";

/**
 * Snapshot spaces can allow non-members to create proposals. Reward pipelines
 * only trust authors holding an explicit role in the proposal's own space.
 */
export const isTrustedProposalAuthor = (proposal: any): boolean => {
  const author = proposal?.author?.toLowerCase();
  if (!author) return false;
  return [
    ...(proposal?.space?.admins ?? []),
    ...(proposal?.space?.members ?? []),
  ].some((role) => role.toLowerCase() === author);
};

const assertTrustedProposalAuthor = (proposal: any): void => {
  if (!isTrustedProposalAuthor(proposal)) {
    throw new Error(
      `Untrusted proposal author ${proposal?.author ?? "unknown"} in ${proposal?.space?.id ?? "unknown space"}`,
    );
  }
};

/**
 * Fetch last proposal ID for all specified spaces with an optional global filter.
 * @param spaces - Array of space IDs
 * @param currentTimestamp - Current timestamp
 * @param filter - "all" to fetch without filtering or a regex pattern string to match titles
 * @returns Record of space IDs to their last proposal IDs
 */
export const fetchLastProposalsIds = async (
  spaces: string[],
  currentTimestamp: number,
  filter: string = "all"
): Promise<Record<string, string>> => {
  const query = gql`
    query Proposals($spaces: [String!], $start_lt: Int!) {
      proposals(
        first: 1000
        skip: 0
        orderBy: "created"
        orderDirection: desc
        where: { space_in: $spaces, type: "weighted", start_lt: $start_lt }
      ) {
        id
        title
        author
        space {
          id
          admins
          members
        }
      }
    }
  `;

  const variables = {
    spaces,
    start_lt: currentTimestamp - WEEK,
  };

  const result = await request(SNAPSHOT_ENDPOINT, query, variables);
  let proposals = result.proposals;

  if (filter !== "all") {
    let regex: RegExp;

    try {
      // Modify the filter string to make it a valid regex pattern
      const modifiedFilter = filter.replace(/^\*/, ".*");
      regex = new RegExp(modifiedFilter);
    } catch (error) {
      throw new Error(`Invalid regex pattern provided for filter: "${filter}"`);
    }

    // Filter proposals based on the regex pattern
    proposals = proposals.filter((proposal: any) => regex.test(proposal.title));
  }

  proposals = proposals.filter(isTrustedProposalAuthor);

  const proposalIdPerSpace: Record<string, string> = {};
  for (const space of spaces) {
    for (const proposal of proposals) {
      if (proposal.space.id !== space) {
        continue;
      }

      proposalIdPerSpace[space] = proposal.id;
      break; // Stop after finding the latest matching proposal for the space
    }
  }

  return proposalIdPerSpace;
};



/**
 * Fetch last proposal ID for all specified spaces with an optional global filter.
 * @param spaces - Array of space IDs
 * @param currentTimestamp - Current timestamp
 * @param filter - "all" to fetch without filtering or a regex pattern string to match titles
 * @returns Record of space IDs to their last proposal IDs
 */
export const fetchLastProposalsIdsCurrentPeriod = async (
  spaces: string[],
  currentTimestamp: number,
  filter: string = "all"
): Promise<Record<string, string>> => {
  const query = gql`
    query Proposals($spaces: [String!], $start_lt: Int!) {
      proposals(
        first: 1000
        skip: 0
        orderBy: "created"
        orderDirection: desc
        where: { space_in: $spaces, type: "weighted", start_lt: $start_lt }
      ) {
        id
        title
        author
        space {
          id
          admins
          members
        }
      }
    }
  `;

  const variables = {
    spaces,
    start_lt: currentTimestamp,
  };

  const result = await request(SNAPSHOT_ENDPOINT, query, variables);
  let proposals = result.proposals;

  if (filter !== "all") {
    let regex: RegExp;

    try {
      // Modify the filter string to make it a valid regex pattern
      const modifiedFilter = filter.replace(/^\*/, ".*");
      regex = new RegExp(modifiedFilter);
    } catch (error) {
      throw new Error(`Invalid regex pattern provided for filter: "${filter}"`);
    }

    // Filter proposals based on the regex pattern
    proposals = proposals.filter((proposal: any) => regex.test(proposal.title));
  }

  proposals = proposals.filter(isTrustedProposalAuthor);

  const proposalIdPerSpace: Record<string, string> = {};
  for (const space of spaces) {
    for (const proposal of proposals) {
      if (proposal.space.id !== space) {
        continue;
      }

      proposalIdPerSpace[space] = proposal.id;
      break; // Stop after finding the latest matching proposal for the space
    }
  }

  return proposalIdPerSpace;
};


/**
 * Fetch proposal IDs based on specified periods for a space
 * @param space - Space ID
 * @param periods - Array of period timestamps
 * @param currentTimestamp - Current timestamp
 * @returns Record of period timestamps to their corresponding proposal IDs
 */
export const fetchProposalsIdsBasedOnExactPeriods = async (
  space: string,
  periods: string[],
  currentTimestamp: number
): Promise<Record<string, string>> => {
  const query = gql`
    query Proposals {
      proposals(
        first: 1000
        skip: 0
        orderBy: "created",
        orderDirection: desc,
        where: {
          space_in: ["${space}"]
          type: "weighted"
          start_lt: ${currentTimestamp}
          title_contains: "Gauge vote"
        }
      ) {
        id
        title
        end
        created
        author
        space {
          id
          admins
          members
        }
      }
    }
  `;
  const result = await request(SNAPSHOT_ENDPOINT, query);
  const proposals = result.proposals.filter(isTrustedProposalAuthor);

  let associated_timestamps: Record<string, string> = {};
  for (const period of periods) {
    const periodTimestamp = parseInt(period);
    const reportPeriod = (Math.floor(periodTimestamp / WEEK) * WEEK) - WEEK;

    const matchingProposal = proposals.find((proposal: any) => {
      const proposalPeriod = Math.floor(proposal.created / WEEK) * WEEK;
      return proposalPeriod === reportPeriod;
    });

    if (matchingProposal) {
      associated_timestamps[period] = matchingProposal.id;
    } else {
      // Try to find the closest proposal before this period
      const closestProposal = proposals
        .filter((proposal: any) => Math.floor(proposal.created / WEEK) * WEEK <= reportPeriod)
        .sort((a: any, b: any) => b.created - a.created)[0];
      
      if (closestProposal) {
        associated_timestamps[period] = closestProposal.id;
      }
    }
  }

  return associated_timestamps;
};

/**
 * Fetch a specific proposal by ID
 * @param idProposal - Proposal ID
 * @returns Proposal details
 */
export const getProposal = async (idProposal: string): Promise<Proposal> => {
  const QUERY_PROPOSAL = gql`
    query Proposal($id: String!) {
      proposal(id: $id) {
        id
        ipfs
        title
        body
        start
        end
        state
        author
        created
        choices
        snapshot
        type
        strategies {
          name
          params
        }
        space {
          id
          name
          admins
          members
          avatar
          symbol
        }
        scores_state
        scores_total
        scores
        votes
      }
    }
  `;

  const result = await request(SNAPSHOT_ENDPOINT, QUERY_PROPOSAL, {
    id: idProposal,
  });
  if (/gauge vote/i.test(result.proposal?.title ?? "")) {
    assertTrustedProposalAuthor(result.proposal);
  }
  return result.proposal;
};

export const getLastClosedProposal = async (space: string): Promise<Proposal> => {
  const proposals = await getLastClosedProposals(space, 1);
  return proposals[0];
};

/**
 * Fetch the last N closed "Gauge vote" proposals for a space
 * @param space - Space ID
 * @param count - Number of proposals to fetch
 * @returns Array of proposals (newest first)
 */
export const getLastClosedProposals = async (space: string, count: number): Promise<Proposal[]> => {
  const QUERY_PROPOSALS = gql`
    query Proposals {
      proposals(
        first: 1000
        skip: 0
        orderBy: "created",
        orderDirection: desc,
        where: {
          space: "${space}"
          type: "weighted"
          state: "closed"
          title_contains: "Gauge vote"
        }
      ) {
        id
        ipfs
        title
        body
        start
        end
        state
        author
        created
        choices
        snapshot
        type
        strategies {
          name
          params
        }
        space {
          id
          name
          admins
          members
          avatar
          symbol
        }
        scores_state
        scores_total
        scores
        votes
      }
    }
  `;

  const result = await request(SNAPSHOT_ENDPOINT, QUERY_PROPOSALS);
  return result.proposals.filter(isTrustedProposalAuthor).slice(0, count);
};

// Snapshot's VoteWhere has no id_gt cursor. In a closed proposal, skip only
// the already consumed rows in the boundary second, never the entire second.
const getSdCrvBallots = async (proposalId: string): Promise<Vote[]> => {
  const QUERY_VOTES = gql`
    query SdCrvVotes($where: VoteWhere!, $skip: Int!) {
      votes(first: 1000, skip: $skip, where: $where, orderBy: "created", orderDirection: desc) {
        id ipfs voter created choice vp vp_by_strategy
      }
    }
  `;

  const votes: Vote[] = [];
  const seen = new Set<string>();
  const voters = new Set<string>();
  let created: number | undefined;
  let skip = 0;
  while (true) {
    const result = await request(SNAPSHOT_ENDPOINT, QUERY_VOTES, {
      where: { proposal: proposalId, space: SDCRV_SPACE, created_lte: created },
      skip,
    });
    const page: Vote[] = result.votes;
    if (!Array.isArray(page)) throw new Error("Missing Snapshot votes page");
    for (const vote of page) {
      const voter = vote.voter?.toLowerCase();
      if (!vote.id || seen.has(vote.id) || !voter || voters.has(voter) || !Number.isSafeInteger(vote.created)) {
        throw new Error(`Invalid or repeated sdCRV ballot while paginating ${proposalId}`);
      }
      if (!Number.isFinite(vote.vp) || vote.vp < 0) {
        throw new Error(`Invalid sdCRV ballot voting power for ${vote.id}`);
      }
      seen.add(vote.id);
      voters.add(voter);
      votes.push(vote);
    }
    if (page.length < 1000) return votes;
    const boundary = page[page.length - 1].created;
    skip = (boundary === created ? skip : 0) + page.filter(vote => vote.created === boundary).length;
    created = boundary;
  }
};

/**
 * Read every accepted sdCRV ballot for direct-vote precedence, including zero VP.
 * The legacy query for other spaces returns positive-VP ballots.
 * @param proposalId - Proposal ID
 * @returns Array of votes
 */
export const getVoters = async (proposalId: string, space?: string): Promise<any[]> => {
  if (space === SDCRV_SPACE) return getSdCrvBallots(proposalId);
  const QUERY_VOTES = gql`
    query Proposal(
      $proposal: String!
      $orderBy: String
      $orderDirection: OrderDirection
      $created: Int
    ) {
      votes(
        first: 1000
        where: { proposal: $proposal, vp_gt: 0, created_lt: $created }
        orderBy: $orderBy
        orderDirection: $orderDirection
      ) {
        id
        ipfs
        voter
        created
        choice
        vp
        vp_by_strategy
      }
    }
  `;

  let votes: any[] = [];
  let run = true;
  let created = null;

  // Fetch all data
  do {
    let params: any = {
      proposal: proposalId,
      orderBy: "created",
      orderDirection: "desc",
    };

    if (created) {
      params["created"] = created;
    }

    const result = await request(SNAPSHOT_ENDPOINT, QUERY_VOTES, params);

    if (result.votes?.length > 0) {
      votes = votes.concat(result.votes);
      created = result.votes[result.votes.length - 1].created;
    } else {
      run = false;
    }
  } while (run);

  return votes;
};

interface ScoreResponse {
  result?: {
    scores: Record<string, number>[];
  };
}

const SCORE_API_URL = "https://score.snapshot.org/api/scores";

const isRetryableAxiosError = (err: any): boolean => {
  if (!err) return false;
  const status = err?.response?.status;
  if (status && status >= 500 && status < 600) return true;
  const code = err?.code;
  return (
    code === "ECONNABORTED" ||
    code === "ETIMEDOUT" ||
    code === "ECONNRESET" ||
    code === "EAI_AGAIN"
  );
};

export const postScoresWithRetry = async <T = any>(
  body: unknown,
  attempts: number = 4,
  baseDelayMs: number = 1000
): Promise<{ data: T }> => {
  let lastErr: any;
  for (let i = 0; i < attempts; i++) {
    try {
      return await axios.post<T>(SCORE_API_URL, body, { timeout: 60000 });
    } catch (err: any) {
      lastErr = err;
      if (i === attempts - 1 || !isRetryableAxiosError(err)) throw err;
      const status = err?.response?.status ?? err?.code ?? "unknown";
      const delay = baseDelayMs * 2 ** i;
      console.warn(
        `score.snapshot.org failed (${status}), retry ${i + 1}/${attempts - 1} in ${delay}ms`
      );
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
};

/**
 * Strategies to score a proposal with, pinned to its snapshot block for sdFXN.
 * With removeTwavp, sd-vote-boost-twavp-v4 reads only its first sample at that block and the
 * other sampleStep - 1 at the latest one, so a deposit made after the vote changes the score.
 */
export const pinnedStrategies = (
  proposal: Pick<Proposal, "strategies"> & { space: { id: string } }
): Strategy[] => {
  const pin = (strategies: Strategy[]): Strategy[] =>
    strategies.map((strategy) => {
      const { name, params } = strategy;
      if (name === "delegation") {
        return { ...strategy, params: { ...params, strategies: pin(params.strategies) } };
      }
      return name === "sd-vote-boost-twavp-v4" && params.removeTwavp
        ? { ...strategy, params: { ...params, sampleStep: 1 } }
        : strategy;
    });
  return proposal.space.id === SDFXN_SPACE ? pin(proposal.strategies) : proposal.strategies;
};

/**
 * Get voting power for a list of addresses
 * @param proposal - Proposal object
 * @param addresses - Array of addresses
 * @param network - Network ID (default: '1')
 * @param includeExistingVp - Whether to include existing voting power (default: false)
 * @returns Record of addresses to their voting power
 */
export const getVotingPower = async (
  proposal: Proposal,
  addresses: string[],
  network: string = "1",
  includeExistingVp: boolean = false,
  batchSize: number = 0, // 0 = no batching (default), >0 = batch size
  delayMs: number = 1000 // delay between batches
): Promise<Record<string, number>> => {
  if (addresses.length === 0) return {};
  // If batching is enabled and we have more addresses than batch size
  if (batchSize > 0 && addresses.length > batchSize) {
    console.log(`Batching ${addresses.length} addresses into chunks of ${batchSize}`);
    const result: Record<string, number> = {};

    for (let i = 0; i < addresses.length; i += batchSize) {
      const batch = addresses.slice(i, i + batchSize);
      const batchNum = Math.floor(i / batchSize) + 1;
      const totalBatches = Math.ceil(addresses.length / batchSize);
      console.log(`Processing batch ${batchNum}/${totalBatches} (${batch.length} addresses)`);

      try {
        const batchResult = await getVotingPower(proposal, batch, network, false, 0);
        Object.assign(result, batchResult);

        // Delay between batches (except for last batch)
        if (i + batchSize < addresses.length) {
          await new Promise(resolve => setTimeout(resolve, delayMs));
        }
      } catch (error: any) {
        console.error(`Batch ${batchNum} failed:`, error?.response?.data || error.message);
        throw error;
      }
    }

    if (includeExistingVp) {
      addresses.forEach((address) => {
        const vote = (addresses as any as Vote[]).find(
          (v) => v.voter.toLowerCase() === address.toLowerCase()
        );
        if (vote && vote.vp && vote.vp > 0) {
          result[address.toLowerCase()] = vote.vp;
        }
      });
    }

    return result;
  }

  // Original single-request logic
  try {
    const { data } = await postScoresWithRetry<ScoreResponse>({
      params: {
        network,
        snapshot: parseInt(proposal.snapshot),
        strategies: pinnedStrategies(proposal),
        space: proposal.space.id,
        addresses,
      },
    });

    if (!data?.result?.scores) {
      throw new Error("No scores returned from the API");
    }

    const result: Record<string, number> = {};

    for (const score of data.result.scores) {
      for (const [address, scoreValue] of Object.entries(score)) {
        const normalizedAddress = address.toLowerCase();
        if (!result[normalizedAddress]) {
          result[normalizedAddress] = 0;
        }
        result[normalizedAddress] += scoreValue as number;
      }
    }

    if (includeExistingVp) {
      addresses.forEach((address) => {
        const vote = (addresses as any as Vote[]).find(
          (v) => v.voter.toLowerCase() === address.toLowerCase()
        );
        if (vote && vote.vp && vote.vp > 0) {
          result[address.toLowerCase()] = vote.vp;
        }
      });
    }

    return result;
  } catch (error) {
    console.error("Error in getVotingPower:", error);
    throw error;
  }
};

/**
 * Format voting power result
 * @param votes - Array of votes
 * @param votingPower - Record of addresses to their voting power
 * @returns Formatted array of votes with voting power
 */
export const formatVotingPowerResult = (
  votes: Vote[],
  votingPower: Record<string, number>
): Vote[] => {
  return orderBy(
    votes.map((vote) => ({
      ...vote,
      vp: votingPower[vote.voter.toLowerCase()] || 0,
    })),
    "vp",
    "desc"
  );
};

/**
 * Associate gauges with choice IDs
 * @param proposal - Proposal object
 * @param curveGauges - Array of Curve gauges
 * @returns Record of gauge addresses to their choice IDs
 */
export const associateGaugesPerId = (
  proposal: any,
  curveGauges: any[]
): { [key: string]: { shortName: string; choiceId: number } } => {
  const result: { [key: string]: { shortName: string; choiceId: number } } = {};

  for (let i = 0; i < proposal.choices.length; i++) {
    const choice = proposal.choices[i];
    // Case 1: Direct match with shortName
    let curveGauge = curveGauges.find(
      gauge => gauge.shortName.toLowerCase() === choice.toLowerCase()
    );

    if (!curveGauge) {
      // Case 2: Match by extracting addresses
      const addressMatches = choice.match(/0x[a-fA-F0-9]{4}(?:[a-fA-F0-9]{36})?/g);
      if (addressMatches) {
        // Try to match either full address or short address
        curveGauge = curveGauges.find(gauge => 
          addressMatches.some((addr: any) => {
            const gaugeAddr = gauge.gauge.toLowerCase();
            const matchAddr = addr.toLowerCase();
            return gaugeAddr === matchAddr || gaugeAddr.startsWith(matchAddr);
          })
        );
      }
    }

    if (!curveGauge) {
      // Case 3: Match by pool name without addresses
      const poolName = choice.split(/[\s(]/)[0]; // Get text before space or parenthesis
      curveGauge = curveGauges.find(gauge => 
        gauge.shortName.toLowerCase().includes(poolName.toLowerCase())
      );
    }

    if (curveGauge) {
      const gaugeAddress = (curveGauge.rootGauge || curveGauge.gauge).toLowerCase();
      result[gaugeAddress] = {
        shortName: curveGauge.shortName,
        choiceId: i + 1 // Snapshot choices are 1-indexed
      };
    } else {
      console.warn(`Warning: No matching gauge found for choice: ${choice}`);
    }
  }

  return result;
};

/**

 * All endpoints here : https://raw.githubusercontent.com/snapshot-labs/snapshot.js/master/src/delegationSubgraphs.json
 */
function wait(ms: number) {
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      resolve(ms);
    }, ms);
  });
}

/**
 * Get delegators for a space
 * @param space - Space ID
 * @param delegationAddresses - Array of delegation addresses
 * @param proposalCreatedTimestamp - Timestamp when the proposal was created
 * @returns Array of delegations
 */
export const getDelegators = async (
  space: string,
  delegationAddresses: string[],
  proposalCreatedTimestamp: number
): Promise<Delegation[]> => {
  // Rate limit subgraph
  let delegations: Delegation[] = [];
  let run = true;
  let skip = 0;

  const DELEGATIONS_QUERY = gql`
    query Proposal(
      $skip: Int
      $timestamp: Int
      ) {
      delegations(first: 1000 skip: $skip where: {
        space: "${space}"
        delegate_in: [${delegationAddresses
          .map((delegationAddress) => '"' + delegationAddress + '"')
          .join(",")}]
        timestamp_lte: $timestamp
      }) {
        delegator
        delegate
      }
    }
  `;

  do {
    const result = await request(
      "https://subgraph.satsuma-prod.com/c27342af4445/pierres-team--102159/snapshot/api",
      DELEGATIONS_QUERY,
      { skip, timestamp: proposalCreatedTimestamp }
    );

    if (result.delegations?.length > 0) {
      delegations = delegations.concat(result.delegations);
      skip += 1000;
      await wait(500); // Rate limite subgraph
    } else {
      run = false;
    }
  } while (run);

  return delegations;
};
