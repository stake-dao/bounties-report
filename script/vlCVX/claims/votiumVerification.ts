import fs from "fs";
import path from "path";

interface VotiumPriceEvidence {
  source: "defillama";
  fetchedAt: number;
  timestamp: number;
  price: string;
  priceMicros: string;
}

export interface VotiumRoundEvidence {
  url: string;
  fetchedAt: number;
  data: unknown;
  proposalId: string;
  proposalEnd: number;
  /** The proposal's vlCVX snapshot epoch, not the registry currentEpoch. */
  epoch: number;
  /** The full active set per expanded delegate, in enumeration order including zero-VP wallets. */
  delegators: Record<string, string[]>;
}

export interface VotiumVerification {
  schemaVersion: 1;
  period: number;
  generatedAt: number;
  claimWindow: { fromBlock: string; toBlock: string };
  prices: Record<string, VotiumPriceEvidence>;
  rounds: { curve: VotiumRoundEvidence; fxn: VotiumRoundEvidence };
  tokens: Record<string, { address: string; decimals: number }>;
}

/** Use the historical series itself. Live and fallback quotes may not exist in it. */
export async function fetchVotiumPrices(tokens: string[], period: number): Promise<VotiumVerification["prices"]> {
  if (!tokens.length) return {};
  const fetchedAt = Math.floor(Date.now() / 1000);
  // Thursday's distribution always uses the same Wednesday quote, even on a delayed retry.
  const cutoff = period - 14 * 3600;
  if (!Number.isSafeInteger(period) || period % 604800 !== 0 || fetchedAt < cutoff) {
    throw new Error("Votium prices require a Thursday period and a completed Wednesday 10:00 UTC cutoff");
  }
  const prices: VotiumVerification["prices"] = {};
  let pending = tokens;
  // Only retry missing or out-of-window observations. Never reprice an accepted token.
  for (const [asOf, width] of [[cutoff - 900, "4h"], [cutoff - 7200, "2h"]] as const) {
    const keys = pending.map((token) => `ethereum:${token}`);
    const response = await fetch(`https://coins.llama.fi/prices/historical/${asOf}/${keys.join(",")}?searchWidth=${width}`, {
      signal: AbortSignal.timeout(15_000), redirect: "error", cache: "no-store",
    });
    if (!response.ok) throw new Error(`DefiLlama historical Votium prices: HTTP ${response.status}`);
    const { coins } = await response.json() as { coins?: Record<string, { price: number; timestamp: number }> };
    if (!coins || typeof coins !== "object" || Array.isArray(coins)) throw new Error("Invalid DefiLlama price response");
    const retry: string[] = [];
    for (const [index, token] of pending.entries()) {
      const quote = coins[keys[index]];
      const micros = Math.floor((quote?.price ?? 0) * 1_000_000);
      if (quote !== undefined && (!quote || typeof quote.price !== "number" || !Number.isSafeInteger(micros) || micros <= 0 ||
          !Number.isSafeInteger(quote.timestamp) || quote.timestamp <= 0)) {
        throw new Error(`Missing or invalid historical Votium price for ${token}`);
      }
      if (!quote || quote.timestamp > cutoff || quote.timestamp < cutoff - 14_400) {
        retry.push(token);
        continue;
      }
      prices[token] = {
        source: "defillama", fetchedAt, timestamp: quote.timestamp,
        price: String(quote.price), priceMicros: String(micros),
      };
    }
    if (!retry.length) return prices;
    pending = retry;
  }
  throw new Error(`Missing or invalid historical Votium price for ${pending[0]}`);
}

/** Both files belong to one run. Invalidate before any required source reads. */
export function invalidateVotiumVerification(outputDir: string): void {
  for (const file of ["forwarders_voted_rewards.json", "votium_verification.json"]) {
    fs.rmSync(path.join(outputDir, file), { force: true });
  }
}

/** Never expose rewards without their generation-time evidence. */
export function publishVotiumVerification(
  outputDir: string,
  evidence: VotiumVerification,
  serializedRewards: string
): void {
  try {
    // Standard JSON preserves the full provider response, including arrays.
    fs.writeFileSync(
      path.join(outputDir, "votium_verification.json"),
      JSON.stringify(evidence, null, 2)
    );
    fs.writeFileSync(
      path.join(outputDir, "forwarders_voted_rewards.json"),
      serializedRewards
    );
  } catch (error) {
    invalidateVotiumVerification(outputDir);
    throw error;
  }
}
