import "dotenv/config";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FRAXTAL_SD_FXS, SDFXS_SPACE, SDFXS_UNIVERSAL_MERKLE } from "../utils/constants";
import { getClient } from "../utils/getClients";
import { generateSdTokensMerkle } from "../utils/merkle/sdTokensMerkleGenerator";
import { mergeMerkleData } from "../shared/merkle/generateMerkleTree";
import { getSdFXSTransfersOnFraxtal } from "../reports/fraxtalFetcher";
import { checkSdFxsCumulative, readSdFxsInput, resolveSdFxsBaseline, validateSdFxsInput, SdFxsInput } from "./sdFxsSafety";

export async function generateSdFxsCatchup(inputs: SdFxsInput[], reportsRoot = "bounties-reports") {
  if (!inputs.length) throw new Error("Supply at least one --input <reviewed-period.json>");
  inputs.forEach(validateSdFxsInput);
  const ordered = [...inputs].sort((a, b) => a.period - b.period);
  const last = ordered[ordered.length - 1];
  if (new Set(ordered.map(x => x.period)).size !== ordered.length) throw new Error("Duplicate sdFXS period");
  for (const input of ordered) {
    if (input.baselineRoot !== last.baselineRoot || input.reserveBlock !== last.reserveBlock || input.fraxtalToBlock !== last.fraxtalToBlock) {
      throw new Error("Catch-up periods must share the active baseline, reserve block and funding pin");
    }
  }
  const output = path.join(reportsRoot, String(last.period), "sdTkns", "sdtkns_merkle_252.json");
  // A second run must not restate a reviewed or published tree silently.
  if (existsSync(output)) throw new Error(`sdFXS output already exists: ${output}`);
  const client = await getClient(252);
  const baseline = await resolveSdFxsBaseline(client, ordered[0], reportsRoot);
  let cumulative = baseline.data;
  const periods = [];
  for (const input of ordered) {
    const transfers = await getSdFXSTransfersOnFraxtal({ fromBlock: input.fraxtalFromBlock, toBlock: input.fraxtalToBlock });
    const result = await generateSdTokensMerkle({
      space: SDFXS_SPACE, sdToken: FRAXTAL_SD_FXS, sdTokenSymbol: "sdFXS",
      merkleContract: SDFXS_UNIVERSAL_MERKLE, outputFileName: "sdtkns_merkle_252.json", historical: input,
    }, input.period);
    if (!result) throw new Error(`No sdFXS distribution for ${input.period}`);
    cumulative = mergeMerkleData(cumulative, result.merkleData);
    periods.push({ input, inputTotal: result.inputTotal, allocated: result.statistics.sdFXS.total, dust: result.dust, transfers: { ...transfers, amount: transfers.amount.toString() } });
  }
  const funding = await checkSdFxsCumulative(client, last, baseline.data, cumulative);
  // Funding windows can overlap for delayed batches; count each transfer only once.
  const received = new Map<string, bigint>();
  for (const period of periods) for (const event of period.transfers.transfers) {
    received.set(`${event.transactionHash}:${event.logIndex}`, BigInt(event.amount));
  }
  const receivedTotal = [...received.values()].reduce((sum, amount) => sum + amount, 0n);
  const allocatedInputs = ordered.flatMap(x => x.rewards).reduce((sum, x) => sum + BigInt(x.amountWei), 0n);
  if (allocatedInputs > receivedTotal) throw new Error("Exact sdFXS allocations exceed pinned incoming transfers");
  const blocks = [];
  for (const chainId of [1, 252]) {
    const rpc = await getClient(chainId);
    if (await rpc.getChainId() !== chainId) throw new Error(`Incorrect chain for sdFXS pin ${chainId}`);
    const numbers = new Set(ordered.flatMap(x => chainId === 1
      ? [x.snapshotBlock, x.delegationBlock, x.ethereumFromBlock, x.ethereumToBlock]
      : [x.fraxtalSnapshotBlock, x.reserveBlock, x.fraxtalFromBlock, x.fraxtalToBlock]));
    for (const number of numbers) {
      const block = await rpc.getBlock({ blockNumber: BigInt(number) });
      blocks.push({ chainId, number, hash: block.hash, timestamp: block.timestamp.toString() });
    }
  }
  const evidence = { baseline: baseline.file, baselineRoot: baseline.data.merkleRoot, periods, blocks, funding, root: cumulative.merkleRoot };
  // All RPC, allocation and preservation checks finish before any output is written.
  mkdirSync(path.dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(cumulative, null, 2) + "\n", { flag: "wx" });
  writeFileSync(output.replace(/\.json$/, ".evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
  return evidence;
}

async function main() {
  const args = process.argv.slice(2);
  const inputs: SdFxsInput[] = [];
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] !== "--input" || !args[i + 1]) throw new Error("Usage: generateUniversalMerkleFrax --input <period.json> [--input <period.json> ...]");
    inputs.push(readSdFxsInput(args[i + 1]));
  }
  console.log(JSON.stringify(await generateSdFxsCatchup(inputs), null, 2));
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
