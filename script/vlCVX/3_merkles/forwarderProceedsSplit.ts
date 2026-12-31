import { getAddress, keccak256, parseAbi, parseEventLogs, stringToHex, zeroAddress, type PublicClient, type TransactionReceipt } from "viem";
import { ALL_MIGHT_V2, CRVUSD, SCRVUSD, SWAP_EXECUTOR, VLCVX_DELEGATORS_MERKLE, VLCVX_RECIPIENT, VOTIUM_FORWARDER } from "../../utils/constants";
import { KNOWN_STABLE_TOKENS } from "../../utils/priceSanity";
import type { ScrvUsdTransfer } from "../votiumSplit";

const events = parseAbi([
	"event Swapped(bytes32 indexed operationId,bytes32 indexed laneId,address indexed sellToken,address buyToken,address router,uint256 amountIn,uint256 measuredOut)",
	"event Transfer(address indexed from,address indexed to,uint256 value)",
	"event Deposit(address indexed sender,address indexed owner,uint256 assets,uint256 shares)",
]);
const voteMarket = keccak256(stringToHex("VLCVX_VM_TO_CRVUSD"));
const votium = keccak256(stringToHex("VLCVX_VOTIUM_TO_CRVUSD"));
type Proceeds = Record<string, { sold: bigint; shares: bigint }>;
type Entitlements = Record<string, Record<string, bigint>>;
const SWAP_EXECUTOR_DEPLOYED = 25904232n;
// The sale job sells from $10. Twice that absorbs price moves since the last sale.
const MIN_SALE = 20n * 10n ** 18n;

// A transaction can contain several sales. Close each one at its own Deposit,
// never allocate a transaction-wide mint by an estimated exchange rate.
export function readProceeds(receipt: TransactionReceipt, transfer: ScrvUsdTransfer, fromVotium: boolean): Proceeds {
	const { txHash, amount } = transfer;
	if (receipt.status !== "success" || receipt.to?.toLowerCase() !== "0x067e4f59f6bd026897d771fa430ca261d7c35205" ||
		receipt.transactionHash.toLowerCase() !== txHash.toLowerCase() || amount <= 0n) {
		throw new Error(`Unexpected delegator deposit transaction ${txHash}`);
	}
	const proceeds: Proceeds = {};
	let input: { token: string; amount: bigint } | undefined;
	let received = 0n, swapped = false, deposited = false, minted = 0n, total = 0n;
	const invalid = () => new Error(`Unmatched sale or deposit in ${txHash}`);
	const vault = getAddress(fromVotium ? VOTIUM_FORWARDER : VLCVX_RECIPIENT);
	for (const log of parseEventLogs({ abi: events, logs: receipt.logs, strict: true })) {
		const token = getAddress(log.address);
		if (log.removed) throw invalid();
		if (log.eventName === "Transfer") {
			const { from, to, value } = log.args;
			if (to === SWAP_EXECUTOR) {
				if (input || !value || from !== vault) throw invalid();
				input = { token, amount: value };
			} else if (token === CRVUSD && to === getAddress(ALL_MIGHT_V2) && from === vault) {
				// crvUSD needs no sale: its vault sends it straight to AllMight.
				if (input || !value) throw invalid();
				input = { token, amount: value };
				received = value;
				swapped = true;
			} else if (token === CRVUSD && to === getAddress(ALL_MIGHT_V2)) {
				if (!input || received || !value) throw invalid();
				received = value;
			} else if (token === CRVUSD && from === getAddress(ALL_MIGHT_V2)) {
				if (!swapped || deposited || to !== SCRVUSD || value !== received) throw invalid();
				deposited = true;
			} else if (token === SCRVUSD && to === getAddress(VLCVX_DELEGATORS_MERKLE)) {
				if (!deposited || minted || from !== zeroAddress || !value) throw invalid();
				minted = value;
			}
		} else if (log.eventName === "Swapped" && token === SWAP_EXECUTOR) {
			const { laneId, sellToken, buyToken, amountIn, measuredOut } = log.args;
			if (!input || swapped || laneId !== (fromVotium ? votium : voteMarket) || sellToken !== input.token ||
				amountIn !== input.amount || buyToken !== CRVUSD || !received || measuredOut !== received) throw invalid();
			swapped = true;
		} else if (log.eventName === "Deposit" && token === SCRVUSD) {
			const { sender, owner, assets, shares } = log.args;
			if (!input || !minted || sender !== getAddress(ALL_MIGHT_V2) || owner !== getAddress(VLCVX_DELEGATORS_MERKLE) ||
				assets !== received || shares !== minted) throw invalid();
			const sale = proceeds[input.token.toLowerCase()] ??= { sold: 0n, shares: 0n };
			sale.sold += input.amount;
			sale.shares += shares;
			total += shares;
			input = undefined;
			received = minted = 0n;
			swapped = deposited = false;
		}
	}
	if (input || total !== amount) throw invalid();
	return proceeds;
}

// Preserve the sanity gate's minimum positive quote at 12 decimal places.
export const USD_PICO_DECIMALS = 12;
export const USD_PICO_SCALE = 10n ** BigInt(USD_PICO_DECIMALS);

// Market sanity only. Neither this quote nor its cross-check sets a wallet weight.
export async function delegatorPrices(tokens: string[], period: number) {
	const cutoff = period + 5 * 86400 + 8 * 3600;
	if (!Number.isSafeInteger(period) || period % 604800 !== 0 || Date.now() < cutoff * 1000) {
		throw new Error("Delegator prices require a completed Tuesday 08:00 UTC cutoff");
	}
	const asOf = cutoff - 900;
	const keys = tokens.map(token => `ethereum:${token.toLowerCase()}`);
	const response = await fetch(`https://coins.llama.fi/prices/historical/${asOf}/${keys.join(",")}?searchWidth=4h`, {
		signal: AbortSignal.timeout(15000), redirect: "error", cache: "no-store",
	});
	if (!response.ok) throw new Error(`Delegator price history unavailable: HTTP ${response.status}`);
	const { coins } = await response.json() as { coins?: Record<string, { price: number; timestamp: number }> };
	if (!coins || typeof coins !== "object" || Array.isArray(coins)) throw new Error("Invalid DefiLlama price response");
	const prices: Record<string, number> = {}, observations: Record<string, number> = {};
	for (const [i, token] of tokens.entries()) {
		const quote = coins[keys[i]];
		if (quote === undefined) continue;
		if (!quote || !Number.isSafeInteger(quote.timestamp) || quote.timestamp <= 0 ||
			!Number.isFinite(quote.price) || quote.price >= 1e21 ||
			usdToPico(quote.price, token) <= 0n) {
			throw new Error(`Missing or invalid historical delegator price for ${token}`);
		}
		if (quote.timestamp < cutoff - 14400 || quote.timestamp > cutoff) continue;
		prices[token] = quote.price;
		observations[token] = quote.timestamp;
	}
	if (!Object.keys(prices).length) throw new Error("Missing or invalid historical delegator prices for all sold tokens");
	const missingStable = tokens.find(token => prices[token] === undefined && KNOWN_STABLE_TOKENS.has(token.toLowerCase()));
	if (missingStable) throw new Error(`Missing Tuesday price for stablecoin ${missingStable}; cannot check its peg`);
	return { asOf, prices, observations };
}

// A token without a sale brought nothing into the pot. Leave it out when we never sold it or when it is dust at our
// last sale price. Anything else is a sale that failed, and stays unmatched in proceedsWeights.
export async function unsoldTokens(client: Pick<PublicClient, "getLogs">, block: bigint,
	curve: Entitlements, fxn: Entitlements, batches: Proceeds[]) {
	const unsold: Record<string, bigint> = {};
	for (const wallets of [curve, fxn]) for (const tokens of Object.values(wallets)) {
		for (const [token, amount] of Object.entries(tokens)) {
			if (amount && !batches.some(batch => batch[token])) unsold[token] = (unsold[token] ?? 0n) + amount;
		}
	}
	const sellToken = Object.keys(unsold) as `0x${string}`[];
	if (!sellToken.length) return unsold;
	const last: Record<string, { sold: bigint; received: bigint }> = { [CRVUSD.toLowerCase()]: { sold: 1n, received: 1n } };
	for (let fromBlock = SWAP_EXECUTOR_DEPLOYED; fromBlock <= block; fromBlock += 10_000n) {
		const toBlock = fromBlock + 9_999n < block ? fromBlock + 9_999n : block;
		for (const { args } of await client.getLogs({ address: SWAP_EXECUTOR, event: events[0], args: { sellToken }, fromBlock, toBlock, strict: true })) {
			if (args.buyToken === CRVUSD) last[args.sellToken.toLowerCase()] = { sold: args.amountIn, received: args.measuredOut };
		}
	}
	for (const [token, amount] of Object.entries(unsold)) {
		const sale = last[token];
		if (sale && amount * sale.received >= MIN_SALE * sale.sold) delete unsold[token];
	}
	return unsold;
}

export function proceedsWeights(curve: Entitlements, fxn: Entitlements, batches: Proceeds[], unsold: Record<string, bigint> = {}) {
	const proceeds: Proceeds = {};
	for (const batch of batches) for (const [token, sale] of Object.entries(batch)) {
		if (sale.sold <= 0n || sale.shares <= 0n) throw new Error(`Invalid sale for ${token}`);
		const sum = proceeds[token] ??= { sold: 0n, shares: 0n };
		sum.sold += sale.sold;
		sum.shares += sale.shares;
	}
	// One common denominator keeps every fraction exact, including across platforms.
	const denominator = Object.values(proceeds).reduce((n, sale) => n * sale.sold, 1n);
	const used: Record<string, bigint> = {};
	const weights: Record<string, bigint> = {};
	const sources: Record<string, { curve: bigint; fxn: bigint }> = {};
	for (const platform of ["curve", "fxn"] as const) {
		for (const [wallet, tokens] of Object.entries(platform === "curve" ? curve : fxn)) {
			for (const [token, amount] of Object.entries(tokens)) {
				if (!amount || unsold[token]) continue;
				const sale = proceeds[token];
				if (amount < 0n || !sale) throw new Error(`Unmatched entitlement for ${token}`);
				used[token] = (used[token] ?? 0n) + amount;
				const weight = amount * sale.shares * (denominator / sale.sold);
				weights[wallet] = (weights[wallet] ?? 0n) + weight;
				(sources[wallet] ??= { curve: 0n, fxn: 0n })[platform] += weight;
			}
		}
	}
	if (!Object.keys(weights).length) throw new Error("No VoteMarket entitlement to split the pot");
	for (const [token, { sold }] of Object.entries(proceeds)) {
		if (sold !== used[token]) throw new Error(`Sold ${sold} of ${token}, entitled ${used[token] ?? 0n}`);
	}
	return { weights, sources, proceeds, denominator };
}

/**
 * USD number -> pico-USD bigint via decimal-string conversion: no float
 * multiply, so a $100k token stays exact and a $0.0000000005 token keeps its
 * significant digits (toFixed rounds at the 12th decimal). Rejects
 * non-finite/negative input.
 */
export const usdToPico = (usd: number, label: string): bigint => {
	if (!Number.isFinite(usd) || usd < 0) {
		throw new Error(`${label}: invalid USD price ${usd}`);
	}
	// toFixed(12) never uses exponent notation and rounds the decimal
	// expansion of the float, e.g. 123456.789 -> "123456.789000000000".
	const fixed = usd.toFixed(USD_PICO_DECIMALS);
	const [whole, frac = ""] = fixed.split(".");
	return BigInt(whole) * USD_PICO_SCALE + BigInt(frac.padEnd(USD_PICO_DECIMALS, "0"));
};
