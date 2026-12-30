import fs from "node:fs";
import path from "node:path";
import * as dotenv from "dotenv";
import * as moment from "moment";
dotenv.config();

import { getAddress } from "viem";
import { http, createPublicClient } from "viem";
import { mainnet } from "../../utils/chains";
import { getPrimaryRpcUrl } from "../../utils/rpcConfig";
import type { MerkleData } from "../../interfaces/MerkleData";
import { getClosestBlockTimestamp } from "../../utils/chainUtils";
import {
	CVX_SPACE,
	SCRVUSD,
	CVX_GAUGE_VOTE_PLATFORM_CURVE,
} from "../../utils/constants";
import {
	getOnChainProposal,
	getOnChainVoters,
} from "../../utils/gaugeVotePlatform";
import { getClient } from "../../utils/getClients";
import { distributionVerifier } from "../../utils/merkle/distributionVerifier";
import { createCombineDistribution } from "../../utils/merkle/merkle";
import { findPreviousMerkle } from "../../utils/merkle/findPreviousMerkle";
import { generateMerkleTree } from "../../shared/merkle/generateMerkleTree";
import { getSCRVUsdTransfer } from "../utils";
import {
	hasPerDelegateAttribution,
	getExactGroupAmounts,
} from "../../utils/delegationExact";
import {
	delegatorPrices,
	proceedsWeights,
	readProceeds,
	unsoldTokens,
	unsoldVotium,
} from "./forwarderProceedsSplit";
import {
	assertCarryoverMatchesChain,
	carryoverPath,
	classifyVotiumDeposits,
	isVotiumSwapReceipt,
	findUnconsumedCarryovers,
	pooledVotiumAmounts,
	pooledVotiumRemainder,
	isVotiumSplitActive,
	planVotiumPot,
	serializeCarryover,
	splitVotiumProceeds,
	type VotiumClassification,
} from "../votiumSplit";
import { splitAmountByWeights } from "../2_repartition/delegators";
import { delegatorCredits } from "../../verify/invariants/restatements";
import {
	fetchGeckoTerminalPrices,
	validatePriceVector,
} from "../../utils/priceSanity";

// Number of seconds in one week
const WEEK = 604800;

// Round current UTC time down to the nearest week to get the current period timestamp
const currentPeriodTimestamp = Math.floor(moment.utc().unix() / WEEK) * WEEK;

// A historical recovery must not build this week's root through last week's gate.
const dispatchId = process.env.MAESTRO_DISPATCH_ID;
if (dispatchId && !dispatchId.startsWith(`vlcvx-delegators:${currentPeriodTimestamp}:`)) {
	throw new Error(
		`vlCVX dispatch does not belong to the current reward epoch (${currentPeriodTimestamp})`,
	);
}

// The directory to which we'll write the bounties reports for this period
const reportsDir = path.join(
	"bounties-reports",
	currentPeriodTimestamp.toString(),
	"vlCVX",
);

// Path to the JSON file holding delegation data for this period
const CURVE_DELEGATION_FILE = path.join(
	reportsDir,
	"curve",
	"repartition_delegation.json",
);
const FXN_DELEGATION_FILE = path.join(
	reportsDir,
	"fxn",
	"repartition_delegation.json",
);

// Ensure the required file exists before proceeding
if (!fs.existsSync(CURVE_DELEGATION_FILE)) {
	console.error(`Curve delegation file not found: ${CURVE_DELEGATION_FILE}`);
}
if (!fs.existsSync(FXN_DELEGATION_FILE)) {
	console.error(`FXN delegation file not found: ${FXN_DELEGATION_FILE}`);
}

// Load the delegation data from disk
const curveDelegationData = JSON.parse(
	fs.readFileSync(CURVE_DELEGATION_FILE, "utf8"),
);
const curveDelegationSummary = curveDelegationData.distribution;

let fxnDelegationData: any = null;
let fxnDelegationSummary: any = null;
try {
	fxnDelegationData = JSON.parse(fs.readFileSync(FXN_DELEGATION_FILE, "utf8"));
	fxnDelegationSummary = fxnDelegationData.distribution;
} catch (_error) {
	console.log(
		"No FXN delegation data found, allocating all to Curve delegators",
	);
}

// Extract the total share of forwarders from the loaded delegation summary
const totalCurveForwardersShare = Number.parseFloat(
	curveDelegationSummary.totalForwardersShare,
);
const totalFxnForwardersShare = Number.parseFloat(
	fxnDelegationSummary?.totalForwardersShare || 0,
);

// If no forwarders are present, there's no need to do anything
if (totalCurveForwardersShare <= 0 && totalFxnForwardersShare <= 0) {
	console.warn("No forwarders found in delegation data.");
	process.exit(0);
}

/**
 * Main function to compute forwarder rewards, build a Merkle tree,
 * and run the distribution verifier.
 *
 * Votium money never appears here individually: individually attributed legs
 * are paid raw in the Thursday combined merkle, and the pooled legs' value
 * arrives already swapped inside the sCRVUSD received below, following the
 * same entitlement weights as the VotemarketV2 pot.
 *
 * Since ENG-2105 a round's Votium proceeds land in ONE period (the swap job
 * sells the whole round right after it ends) but are still paid over two: this
 * period keeps half and writes the rest to a carryover artifact that the next
 * distribution picks up. Every other deposit must match a VoteMarket sale.
 */
async function processForwarders() {
	// Idempotency guard: abort if this period's merkle already exists, unless caller
	// explicitly forces a regeneration. Prevents re-running the merkle step after a
	// publish has happened — which would otherwise read a stale `latest/` (pre-fix)
	// or simply waste work and risk inconsistency.
	const outputPath = path.join(reportsDir, "merkle_data_delegators.json");
	if (fs.existsSync(outputPath) && process.env.FORCE_MERKLE !== "true") {
		console.log(
			`Delegators merkle already exists for period ${currentPeriodTimestamp}: ${outputPath}`,
		);
		console.log("Set FORCE_MERKLE=true to regenerate. Exiting.");
		return;
	}

	// Invalidate the previous run's audit artifacts BEFORE recomputing: the
	// verifiers key on these files, so a FORCE_MERKLE re-run must not leave a
	// stale split breakdown or carryover describing a merkle that no longer
	// exists. Both are rewritten from chain state below, so a re-run lands on
	// the same numbers instead of compounding the previous ones.
	fs.rmSync(path.join(reportsDir, "delegators_split_breakdown.json"), {
		force: true,
	});
	fs.rmSync(carryoverPath(currentPeriodTimestamp), { force: true });

	// Create a public viem client for mainnet (using an RPC URL from .env if provided)
	const publicClient = createPublicClient({
		chain: mainnet,
		transport: http(getPrimaryRpcUrl(1)),
	});

	// Fetch the current block number
	const currentBlock = Number(await publicClient.getBlockNumber());

	// We'll look for transfers since the start of the current period,
	// i.e., the block near `currentPeriodTimestamp`
	const minBlock = await getClosestBlockTimestamp(
		"ethereum",
		currentPeriodTimestamp,
	);

	// Query the sCRVUSD transfer data within the specified block range
	const scrvUsdTransfer = await getSCRVUsdTransfer(minBlock, currentBlock);
	const totalScrvUsd = scrvUsdTransfer.amount;
	console.log("Total sCRVUSD received:", totalScrvUsd.toString());

	// Which of it came from the Votium swap, and what the two-week split makes
	// of that. Everything here is derived from chain state and this period's
	// claim data, so a re-run reproduces it exactly.
	const getReceipt = (txHash: string) =>
		publicClient.getTransactionReceipt({ hash: txHash as `0x${string}` });
	const classifyRange = async (
		fromBlock: number,
		toBlock: number,
	): Promise<VotiumClassification> => {
		const { transfers } = await getSCRVUsdTransfer(fromBlock, toBlock);
		return classifyVotiumDeposits(getReceipt, transfers);
	};

	const splitActive = isVotiumSplitActive(currentPeriodTimestamp);
	const batches: ReturnType<typeof readProceeds>[] = [];
	const votiumBatches: typeof batches = [];
	const classification = await classifyVotiumDeposits(async (txHash) => {
		const receipt = await getReceipt(txHash);
		const transfer = scrvUsdTransfer.transfers.find(t => t.txHash.toLowerCase() === txHash);
		if (!transfer) throw new Error(`Missing sCRVUSD transfer ${txHash}`);
		const fromVotium = isVotiumSwapReceipt(receipt.logs);
		const batch = readProceeds(receipt, transfer, fromVotium);
		if (fromVotium && !splitActive) throw new Error("Votium deposit without an active split");
		(fromVotium ? votiumBatches : batches).push(batch);
		return receipt;
	}, scrvUsdTransfer.transfers);

	// A carryover is money that arrived weeks ago, so it is re-derived from the
	// chain over the range it was measured on before any of it is paid out.
	const carryovers = splitActive
		? findUnconsumedCarryovers(currentPeriodTimestamp)
		: [];
	for (const { carry } of carryovers) {
		await assertCarryoverMatchesChain(carry, classifyRange);
	}

	const votiumPlan = planVotiumPot({
		active: splitActive,
		remainder: splitActive
			? pooledVotiumRemainder(currentPeriodTimestamp)
			: { claimDataPresent: false, hasRemainder: false },
		classification,
		carryovers,
	});

	if (splitActive) {
		console.log(
			`Votium split: ${votiumPlan.votiumReceived} wei attributable to the ` +
				`Votium swap (${votiumPlan.votiumTxs.length} tx), withholding ` +
				`${votiumPlan.withheld} wei for the next distribution, carrying in ` +
				`${votiumPlan.carriedIn} wei from ` +
				`[${votiumPlan.carriedInFrom.join(", ")}]`,
		);
	}

	const votiumUnsold = votiumPlan.isRoundWeekA
		? await unsoldVotium(publicClient, BigInt(currentBlock), pooledVotiumAmounts(currentPeriodTimestamp) ?? {}, votiumBatches)
		: {};
	for (const [token, amount] of Object.entries(votiumUnsold)) {
		console.warn(`⚠️ Votium ${token}: ${amount} base units stay unsold in the vault, outside this split`);
	}

	// Subtract a small buffer to avoid minor rounding issues
	const availableForDistribution =
		totalScrvUsd -
		votiumPlan.withheld +
		votiumPlan.carriedIn -
		BigInt(10 ** 14);
	if (availableForDistribution <= 0n) {
		throw new Error(
			`No distributable sCRVUSD remains after the rounding buffer: ${availableForDistribution}`,
		);
	}

	// Money of earlier weeks, already in the distributor and owed once by this list. Never part of the weekly pot.
	const credits = delegatorCredits(currentPeriodTimestamp);
	const creditTotal = Object.values(credits).reduce((sum, amount) => sum + amount, 0n);

	// Merge the two distributions (sum token amounts if same address)
	const combined: {
		[address: string]: { tokens: { [token: string]: bigint } };
	} = {};

	// Helper function to merge token distributions
	const mergeDistributions = (
		source: { [address: string]: { tokens: { [token: string]: bigint } } },
		target: { [address: string]: { tokens: { [token: string]: bigint } } },
	) => {
		for (const [address, data] of Object.entries(source)) {
			if (!target[address]) {
				// If address doesn't exist in target, add it
				target[address] = { tokens: { ...data.tokens } };
			} else {
				// If address exists, sum token amounts
				for (const [token, amount] of Object.entries(data.tokens)) {
					target[address].tokens[token] =
						(target[address].tokens[token] || 0n) + amount;
				}
			}
		}
	};

	// --- Split the pool among Stake DAO's pooled delegator-forwarders ---
	// The "forwarders" ROUTE only contains Stake DAO delegates' forwarders;
	// forwarders behind other delegates are paid raw in the Thursday combined
	// merkle and never appear here. Votium follows the same proceeds weights.
	for (const [label, summary] of [
		["curve", curveDelegationSummary],
		["fxn", fxnDelegationSummary],
	] as const) {
		if (summary && !hasPerDelegateAttribution(summary)) {
			throw new Error(
				`${label} delegation file has no perDelegate attribution ` +
					`(pre-cutover format?) — regenerate the repartition before ` +
					`building the delegators merkle`,
			);
		}
	}

	if (availableForDistribution > 0n) {
		const curveFwdExact = getExactGroupAmounts(
			curveDelegationSummary,
			"forwarders",
		);
		const fxnFwdExact = fxnDelegationSummary
			? getExactGroupAmounts(fxnDelegationSummary, "forwarders")
			: {};
		const unsold = await unsoldTokens(publicClient, BigInt(currentBlock), curveFwdExact, fxnFwdExact, batches);
		for (const [token, amount] of Object.entries(unsold)) {
			console.warn(`⚠️ ${token}: ${amount} base units had no sale and stay in the reward vault, outside this split`);
		}
		const { weights, sources, proceeds, denominator } = proceedsWeights(curveFwdExact, fxnFwdExact, batches, unsold);
		const walletScrvUsd = splitAmountByWeights(availableForDistribution, weights);

		// Keep the market sanity gate separate. Quotes can stop generation, never resize payments.
		const tokenList = Object.keys(proceeds).sort();
		const priceFetchedAt = new Date().toISOString();
		const { asOf, prices: priceUsdByToken, observations } = await delegatorPrices(tokenList, currentPeriodTimestamp);
		const crossPricesUsd = await fetchGeckoTerminalPrices(tokenList);
		const sanity = validatePriceVector({
			pricesUsd: priceUsdByToken,
			crossPricesUsd,
		});
		for (const warning of sanity.warnings) {
			console.warn(`⚠️ price sanity: ${warning}`);
		}
		const priceSanityBypassed =
			sanity.failures.length > 0 &&
			process.env.PRICE_SANITY_BYPASS === "true";
		if (sanity.failures.length > 0) {
			const message = `price sanity failed:\n - ${sanity.failures.join("\n - ")}`;
			if (priceSanityBypassed) {
				console.warn(`⚠️ PRICE_SANITY_BYPASS=true — proceeding despite:\n${message}`);
			} else {
				throw new Error(message);
			}
		}

		const perWalletBreakdown: Record<
			string,
			{
				weight: string;
				total: string;
				sources: { curve: string; fxn: string };
				credit?: string;
			}
		> = {};
		const delegatorDistribution: {
			[address: string]: { tokens: { [token: string]: bigint } };
		} = {};
		for (const [wallet, amount] of Object.entries(walletScrvUsd)) {
			if (amount <= 0n) continue;
			const addr = getAddress(wallet);
			delegatorDistribution[addr] = { tokens: { [SCRVUSD]: amount } };
			perWalletBreakdown[addr] = {
				weight: weights[wallet].toString(),
				total: amount.toString(),
				sources: {
					curve: sources[wallet].curve.toString(),
					fxn: sources[wallet].fxn.toString(),
				},
			};
		}
		for (const [addr, credit] of Object.entries(credits)) {
			const row = (perWalletBreakdown[addr] ??= { weight: "0", total: "0", sources: { curve: "0", fxn: "0" } });
			const total = BigInt(row.total) + credit;
			row.total = total.toString();
			row.credit = credit.toString();
			delegatorDistribution[addr] = { tokens: { [SCRVUSD]: total } };
		}
		mergeDistributions(delegatorDistribution, combined);

		// Audit artifact: records the realized sales, how the pot was
		// composed, and lets verifyForwardersMerkle / the inline verifier check
		// exact per-address deltas. `votium.carriedInFrom` is also what marks a
		// carryover as paid, so a later period never pays it twice.
		const breakdownPath = path.join(
			reportsDir,
			"delegators_split_breakdown.json",
		);
		fs.mkdirSync(reportsDir, { recursive: true });
		fs.writeFileSync(
			breakdownPath,
			JSON.stringify(
				{
					period: currentPeriodTimestamp,
					mode: "realized-votemarket-proceeds",
					availableForDistribution: availableForDistribution.toString(),
					credits: creditTotal.toString(),
					weightDenominator: denominator.toString(),
					proceeds: Object.fromEntries(Object.entries(proceeds).map(([token, sale]) =>
						[token, { sold: sale.sold.toString(), shares: sale.shares.toString() }])),
					unsold: Object.fromEntries(Object.entries(unsold).map(([token, amount]) => [token, amount.toString()])),
					// The window the pot was measured over, so verifiers re-read
					// exactly what this run saw instead of "everything up to now",
					// which drifts as soon as another deposit lands.
					fromBlock: minBlock,
					toBlock: currentBlock,
					received: totalScrvUsd.toString(),
					votium: {
						splitActive,
						isRoundWeekA: votiumPlan.isRoundWeekA,
						votiumReceived: votiumPlan.votiumReceived.toString(),
						nonVotiumReceived: votiumPlan.nonVotiumReceived.toString(),
						withheld: votiumPlan.withheld.toString(),
						carriedIn: votiumPlan.carriedIn.toString(),
						carriedInFrom: votiumPlan.carriedInFrom,
						votiumTxs: votiumPlan.votiumTxs,
						unsold: Object.fromEntries(Object.entries(votiumUnsold).map(([token, amount]) => [token, amount.toString()])),
					},
					pricesUsd: priceUsdByToken,
					priceProvenance: {
						purpose: "market sanity only",
						primary: "defillama coins/prices/historical (Tuesday 07:45 UTC, searchWidth=4h)",
						asOf,
						observations,
						cross: "geckoterminal simple/token_price",
						fetchedAt: priceFetchedAt,
						crossPricesUsd,
						fallbackSourcedTokens: [],
						deviations: sanity.deviations,
						warnings: sanity.warnings,
						failures: sanity.failures,
						bypassed: priceSanityBypassed,
					},
					perWallet: perWalletBreakdown,
				},
				null,
				2,
			),
		);
		console.log(
			`${Object.keys(perWalletBreakdown).length} forwarder(s) paid by ` +
				`realized VoteMarket proceeds; ` +
				`breakdown saved to ${breakdownPath}`,
		);
	} else {
		console.log(
			"No sCRVUSD left for the delegator split after the Votium payouts.",
		);
	}

	// Load previous Merkle data for forwarders from the PREVIOUS PERIOD's archived file.
	// Do NOT read `bounties-reports/latest/` — it is overwritten by the publish step
	// within the current period, and reading it as "previous" on a re-run causes the
	// current period's delta to be added on top of an already-cumulative merkle (2×).
	const { data: previousMerkleData, foundAt } = findPreviousMerkle(
		currentPeriodTimestamp,
		"vlCVX/merkle_data_delegators.json",
	);
	if (foundAt) {
		console.log(`Loaded previous merkle data for delegators from ${foundAt}`);
	} else {
		console.log("No previous merkle data found for delegators (scanned 12 weeks)");
	}

	// Combine the current distribution with the previous claims
	// so that any leftover / carry-over amounts remain claimable
	const currentDistribution = { distribution: combined };
	const universalMerkle = createCombineDistribution(
		currentDistribution,
		previousMerkleData,
	);

	const newMerkleData: MerkleData = generateMerkleTree(universalMerkle);

	console.log("Delegators Merkle Root:", newMerkleData.merkleRoot);

	// Integrity check: the cumulative delta across the new merkle vs the
	// previous one must equal what this period is entitled to distribute —
	// what arrived on-chain, less the half held back for the next period, plus
	// any half carried in and any registered credit. Checked in BOTH directions: too much still means a
	// stale `previousMerkleData` re-accumulated (the classic 2x), too little
	// means the pot was under-distributed, which under the carryover scheme
	// would silently strand money instead of paying it late.
	const sumScrvUsd = (data: MerkleData): bigint => {
		let total = 0n;
		for (const claim of Object.values(data.claims || {})) {
			const tok = (claim as any)?.tokens?.[SCRVUSD];
			if (tok?.amount) total += BigInt(tok.amount);
		}
		return total;
	};
	const newCumulative = sumScrvUsd(newMerkleData);
	const prevCumulative = sumScrvUsd(previousMerkleData);
	const delta = newCumulative - prevCumulative;
	if (delta !== availableForDistribution + creditTotal) {
		throw new Error(
			`Delegators merkle integrity check failed: cumulative delta ${delta} ` +
				`does not match the distributable pot ${availableForDistribution} plus credits ${creditTotal} ` +
				`(received ${totalScrvUsd}, withheld ${votiumPlan.withheld}, ` +
				`carried in ${votiumPlan.carriedIn}). Likely causes: stale ` +
				"previousMerkleData reinjection (re-run after publish), or a pot " +
				"that was not fully allocated.",
		);
	}

	// Ensure output directory exists
	if (!fs.existsSync(reportsDir)) {
		fs.mkdirSync(reportsDir, { recursive: true });
	}

	// Write the newly generated Merkle data to a JSON file
	fs.writeFileSync(outputPath, JSON.stringify(newMerkleData, null, 2));
	console.log(
		"Delegators Merkle tree generated and saved as merkle_data_delegators.json",
	);

	// The withheld half becomes an instruction for the next distribution —
	// written only now, like the Thursday withdrawal instruction, so a run that
	// died before producing a merkle cannot leave a claim on money it never
	// withheld.
	if (votiumPlan.withheld > 0n) {
		const { distributed, carried } = splitVotiumProceeds(
			votiumPlan.votiumReceived,
		);
		const carryFile = carryoverPath(currentPeriodTimestamp);
		fs.writeFileSync(
			carryFile,
			serializeCarryover({
				period: currentPeriodTimestamp,
				votiumScrvUsd: votiumPlan.votiumReceived,
				distributed,
				carried,
				fromBlock: minBlock,
				toBlock: currentBlock,
				sourceTxs: votiumPlan.votiumTxs,
			}),
		);
		console.log(
			`Votium carryover saved to ${carryFile}: ${carried} wei for the next ` +
				"delegators distribution",
		);
	}

	// Attempt to verify distribution on mainnet
	try {
		const client = await getClient(1);
		// Pin the proposal to the running period (started the previous Thursday):
		// the Tuesday delegators merkle distributes that Thursday's repartition,
		// and must not drift onto a round that finalized in between.
		const proposal = await getOnChainProposal(
			CVX_GAUGE_VOTE_PLATFORM_CURVE,
			CVX_SPACE,
			client,
			{ targetPeriod: currentPeriodTimestamp },
		);
		const votes = await getOnChainVoters(
			CVX_GAUGE_VOTE_PLATFORM_CURVE,
			Number(proposal.id),
			proposal,
			client,
		);
		console.log("Running verifier with on-chain proposalId:", proposal.id);

		distributionVerifier(
			CVX_SPACE,
			mainnet,
			"0x17F513CDE031C8B1E878Bde1Cb020cE29f77f380", // Target contract
			newMerkleData,
			previousMerkleData,
			currentDistribution.distribution,
			proposal.id,
			"forwarders",
			{ proposal, votes },
		);
	} catch (error) {
		console.error("Error running distribution verifier:", error);
	}
}

// Run the forwarders processing flow
processForwarders().catch((error) => {
  console.error(error);
  process.exit(1);
});
