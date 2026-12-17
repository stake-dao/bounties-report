import { checkDelegationPair, DELEGATION_TARGETS, fetchAllDelegators } from "../utils/cacheUtils";
import { verifyAllSpacesAgainstRPC } from "../utils/delegationRPCUtils";

export async function indexDelegators(chainId: string) {
  const block = await fetchAllDelegators(chainId, DELEGATION_TARGETS);
  if (chainId === "1") {
    for (const target of DELEGATION_TARGETS) {
      await verifyAllSpacesAgainstRPC(chainId, target, block);
    }
  }
  const pair = await checkDelegationPair(chainId, Math.floor(Date.now() / 1000) - 7200);
  if (BigInt(pair.block) !== block) throw new Error(`Expected checkpoint ${block}, found ${pair.block}`);
}

if (require.main === module) {
  const [chainId, action, since] = process.argv.slice(2);
  const run = action === "--check-since"
    ? checkDelegationPair(chainId, Number(since))
    : indexDelegators(chainId);
  run.catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
