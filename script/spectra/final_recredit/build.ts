/**
 * Prepares (never publishes) a corrected list for the sdSPECTRA distributor
 * on Base. It credits the sdSPECTRA and WETH the contract holds
 * beyond what the live list owes.
 *
 * Every week is split again from source: money that reached the distributor,
 * Snapshot votes, and voting power read on chain at the vote's snapshot block.
 * The vote of a week is the last one closed at its Thursday 00:00 UTC. A wallet
 * gets what it should have received over all weeks minus what the lists already
 * credited. Nobody goes down, so the few sdSPECTRA over-credited in the past are
 * shared by everyone else as one common reduction.
 *
 * Usage: BASE_RPC=<archive> ETHEREUM_RPC=<archive> \
 *   pnpm tsx script/spectra/final_recredit/build.ts <baseBlock> <outDir>
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createPublicClient, erc20Abi, formatUnits, getAddress, http, parseAbi, parseUnits } from "viem";
import { base, mainnet } from "viem/chains";
import { MerkleData } from "../../interfaces/MerkleData";
import { generateMerkleTree } from "../../shared/merkle/generateMerkleTree";
import { processAllDelegators } from "../../utils/cacheUtils";
import { AUTO_VOTER_DELEGATION_ADDRESS, DELEGATION_ADDRESS, SD_SPECTRA, SPACE_TO_CHAIN_ID, SPECTRA_MERKLE_ADDRESS, SPECTRA_SPACE } from "../../utils/constants";
import { getLastClosedProposals, getVoters } from "../../utils/snapshot";
import { computeRoot, toPairMap } from "../../verify/invariants/artifact";

type Address = `0x${string}`;
type Amounts = Map<string, bigint>;

const REPORTS = "bounties-reports";
const LIVE = `${REPORTS}/latest/sdTkns/sdtkns_merkle_8453.json`;
const WETH = "0x4200000000000000000000000000000000000006";
const FIRST_WEEK = 1745452800; // first sdSPECTRA week, 2025-04-24
const UNIT = 10n ** 18n;

const EUR = "base-sjEUR(jEURx)-07/16/2026";
const USDN = "ethereum-sw-WUSDN(USDN)-01/12/2027";
/**
 * Weeks whose report names the wrong pool or does not exist. Wei minted to the
 * distributor by the swap of that week's USDC, claimed for the EUR pool.
 */
const FUNDED: Record<number, Record<string, bigint>> = {
  1773878400: { [EUR]: 59206157768363675222016n }, // tx 0x8616cfa2
  1775088000: { [EUR]: 46323083416575072534528n }, // tx 0xf09a3e45
  1776902400: { [EUR]: 61511313110541998751744n }, // tx 0x14295466, no report
  1778112000: { [EUR]: 22147185756265117795326n }, // tx 0xb2b86cf9
  // The 2026-05-20 swap (tx 0x392cd1e4) sold the SDEX claimed on 2026-04-16.
  1776297600: { [EUR]: 39062283448843797412203n, [USDN]: 38582262560102920071148n },
  1778716800: {},
  1779321600: {},
};
/**
 * SDEX of six weeks went unsold to DELEGATION_RECIPIENT, was sold as one lot
 * (tx 0xa658c971, 0x7dff04fa) and minted on 2026-06-11 (tx 0x443c1a7f) with
 * that week's USDC. Each week gets the lot in proportion to its SDEX.
 */
const JUNE_LOT = 270525739236131074392125n - 41848558760000000000000n;
const SDEX: Record<number, bigint> = {
  1773878400: 49675917484915219034157n,
  1775088000: 89281476346125530479360n,
  1776902400: 91612281586749701958039n,
  1778112000: 94524662277189525569101n,
  1778716800: 96179786693827776554863n,
  1779321600: 155403080296697023454568n,
};
/** WETH of 2025-03-27, funded in tx 0x3e8b5f1e and never listed. Vote closed 2025-03-25. */
const APW_SPACE = "sdapw.eth";
const APW_VOTE = "0x866c4c633f4d00aee43bee6970eb5dce8b9b55b3d4ab17341b49dd68f84b83b5";
const APW_POOLS = ["ethereum-sw-RLP-06/26/2025", "ethereum-slvlUSD-04/13/2025", "ethereum-yvCurve-GHO-USR-08/07/2025"];
const APW_SNAPSHOT = 22084952n;

const SPECTRA_GAUGE = "0xeFd0248D2C05075815e0c38f0Bd9C1645706DF3F";
const APW_GAUGE = "0x9c9d06C7378909C6d0A2A0017Bb409F7fb8004E0";
const LOCKER = "0x6a89228055C7C28430692E342F149f37462B478B";
/** Boost read by the Snapshot strategy: veSDT, then vlSDT from 2026-04-29. */
const BOOSTS = [
  { supply: "0x0C30476f66034E11782938DF8e4384970B6c9e8a", proxy: "0xD67bdBefF01Fc492f1864E61756E5FBB3f173506" },
  { supply: "0x94818A7baa7e9F5dC62ce4da1B52ef9a760b80B8", proxy: "0xaB05ca46d1c78CAbB051efFE35099714Cad2AddA" },
] as const;

const abi = parseAbi([
  "function root() view returns (bytes32)",
  "function claimed(address,address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function working_balances(address) view returns (uint256)",
  "function adjusted_balance_of(address) view returns (uint256)",
  "function locked(uint256) view returns ((int128 amount,uint256 end,bool permanent))",
]);
const l2 = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC ?? "https://base.gateway.tenderly.co", { retryCount: 8 }) });
const l1 = createPublicClient({ chain: mainnet, transport: http(process.env.ETHEREUM_RPC ?? "https://mainnet.gateway.tenderly.co", { retryCount: 8 }) });

const add = (map: Amounts, key: string, value: bigint) => map.set(key, (map.get(key) ?? 0n) + value);
const sum = (values: Iterable<bigint>) => [...values].reduce((a, b) => a + b, 0n);
const fixed = (value: number) => parseUnits(value.toFixed(9) as `${number}`, 9);

async function ethereumBlockAt(timestamp: number): Promise<bigint> {
  const query = `{blocks(where:{ts:${timestamp},network_in:["1"]}){number}}`;
  const response = await fetch("https://blockfinder.snapshot.org", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query }) });
  return BigInt((await response.json()).data.blocks[0].number);
}

/** Delegators of `delegate` that did not vote themselves, as Snapshot counts them. */
async function poolOf(space: string, timestamp: number, delegate: string, voters: Set<string>) {
  const users = await processAllDelegators(space, timestamp, delegate);
  return [...new Set(users.map((user) => user.toLowerCase()))].filter((user) => !voters.has(user));
}

/** Exact working balances behind a vote. Refuses the vote unless they give back the power Snapshot recorded. */
async function delegatorWeights(proposal: any, votes: any[]) {
  const blockNumber = BigInt(proposal.snapshot);
  const timestamp = Number((await l2.getBlock({ blockNumber })).timestamp);
  const voters = new Set<string>(votes.map((vote) => vote.voter.toLowerCase()));
  const pools = new Map<string, string[]>();
  for (const delegate of [DELEGATION_ADDRESS, AUTO_VOTER_DELEGATION_ADDRESS].map((a) => a.toLowerCase())) {
    if (voters.has(delegate)) pools.set(delegate, await poolOf(SPECTRA_SPACE, timestamp, delegate, voters));
  }
  const users = [...new Set([...pools.keys(), ...[...pools.values()].flat()])] as Address[];
  const read = { allowFailure: false } as const;
  const balances = (await l2.multicall({ ...read, blockNumber, contracts: users.map((user) => ({ address: SPECTRA_GAUGE, abi, functionName: "balanceOf", args: [user] }) as const) })) as bigint[];
  const [gaugeSupply, locked] = await Promise.all([
    l2.readContract({ address: SPECTRA_GAUGE, abi, functionName: "totalSupply", blockNumber }),
    l2.readContract({ address: LOCKER, abi, functionName: "locked", args: [1263n], blockNumber }),
  ]);
  const ethereumBlock = await ethereumBlockAt(timestamp);
  for (const boost of BOOSTS) {
    const at = { blockNumber: ethereumBlock };
    if (!(await l1.getCode({ address: boost.proxy, ...at }))) continue;
    const supply = await l1.readContract({ address: boost.supply, abi, functionName: "totalSupply", ...at });
    const boosts = await l1.multicall({ ...at, allowFailure: true, contracts: users.map((user) => ({ address: boost.proxy, abi, functionName: "adjusted_balance_of", args: [user] }) as const) });
    if (supply === 0n || boosts.some((b) => b.status !== "success")) continue;
    // min(l, 40% l + 60% gaugeSupply * boost / supply), scaled by 100 * supply.
    const weight = new Map(users.map((user, i) => {
      const own = balances[i] * supply;
      const boosted = 40n * own + 60n * gaugeSupply * (boosts[i].result as bigint);
      return [user as string, boosted < 100n * own ? boosted : 100n * own];
    }));
    const matches = [...pools].every(([delegate, members]) => {
      const working = sum([delegate, ...members].map((user) => weight.get(user)!));
      const power = (working * locked.amount) / (100n * supply) / 10_000n;
      const recorded = votes.find((vote) => vote.voter.toLowerCase() === delegate).vp as number;
      return Math.abs(Number(formatUnits(power, 36)) / recorded - 1) < 1e-12;
    });
    if (!matches) continue;
    for (const delegate of pools.keys()) assert.equal(weight.get(delegate), 0n, `${delegate} holds power of its own`);
    return new Map([...pools].map(([delegate, members]) => [delegate, new Map(members.map((user) => [user, weight.get(user)!]))]));
  }
  throw new Error(`cannot reproduce the recorded power of "${proposal.title}"`);
}

function choiceOf(proposal: any, pool: string): string {
  const tail = (name: string) => name.slice(name.indexOf("-") + 1).toLowerCase();
  let index = proposal.choices.findIndex((choice: string) => choice.toLowerCase() === pool.toLowerCase());
  if (index < 0) index = proposal.choices.findIndex((choice: string) => tail(choice) === tail(pool));
  assert(index >= 0, `${pool} is not in "${proposal.title}"`);
  return String(index + 1);
}

function split(total: bigint, weights: Map<string, bigint>, out: Amounts) {
  const all = sum(weights.values());
  assert(all > 0n, "nobody to pay");
  for (const [user, weight] of weights) if (weight > 0n) add(out, user, (total * weight) / all);
}

function reportOf(week: number): Record<string, bigint> {
  const file = `${REPORTS}/${week}/spectra.csv`;
  const out: Record<string, bigint> = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf8").trim().split("\n").slice(1)) {
    const cells = line.split(";");
    out[cells[0]] = (out[cells[0]] ?? 0n) + parseUnits(cells[5] as `${number}`, 18);
  }
  return out;
}

function creditedOf(week: number, token: string): Amounts {
  const out: Amounts = new Map();
  const file = `${REPORTS}/${week}/spectra/repartition.json`;
  if (!fs.existsSync(file)) return out;
  for (const [user, { tokens }] of Object.entries<any>(JSON.parse(fs.readFileSync(file, "utf8")).distribution)) {
    for (const [address, amount] of Object.entries<string>(tokens)) if (address.toLowerCase() === token.toLowerCase()) add(out, user.toLowerCase(), BigInt(amount));
  }
  return out;
}

async function sdSpectraOwed() {
  const proposals = await getLastClosedProposals(SPECTRA_SPACE, 200);
  const lot = sum(Object.values(SDEX));
  const weeks = [...new Set([...fs.readdirSync(REPORTS).map(Number).filter((week) => week >= FIRST_WEEK && fs.existsSync(`${REPORTS}/${week}/spectra.csv`)), ...Object.keys(FUNDED).map(Number)])].sort();
  const owed: Amounts = new Map(), credited: Amounts = new Map(), report: any[] = [];
  for (const week of weeks) {
    const pools = { ...(FUNDED[week] ?? reportOf(week)) };
    if (SDEX[week]) pools[USDN] = (pools[USDN] ?? 0n) + (JUNE_LOT * SDEX[week]) / lot;
    if (!Object.keys(pools).length) continue;
    const proposal = proposals.filter((p) => p.end <= week).sort((a, b) => b.end - a.end)[0];
    const votes = await getVoters(proposal.id);
    await new Promise((resolve) => setTimeout(resolve, 2500)); // the Snapshot hub allows about 60 requests a minute
    const delegators = await delegatorWeights(proposal, votes);
    const due: Amounts = new Map();
    for (const [pool, amount] of Object.entries(pools)) {
      const choice = choiceOf(proposal, pool);
      const weights = new Map<string, bigint>();
      for (const vote of votes) {
        const picked = fixed(vote.choice[choice] ?? 0);
        if (picked > 0n) weights.set(vote.voter.toLowerCase(), (fixed(vote.vp) * picked * UNIT) / sum(Object.values<number>(vote.choice).map(fixed)));
      }
      assert(weights.size > 0, `no vote for ${pool} in week ${week}`);
      split(amount, weights, due);
    }
    for (const [delegate, weights] of delegators) {
      const amount = due.get(delegate);
      due.delete(delegate);
      if (amount) split(amount, weights, due);
    }
    const listed = creditedOf(week, SD_SPECTRA);
    let moved = 0n;
    for (const user of new Set([...due.keys(), ...listed.keys()])) {
      const gap = (due.get(user) ?? 0n) - (listed.get(user) ?? 0n);
      if (gap < 0n) moved -= gap;
    }
    for (const [user, amount] of due) add(owed, user, amount);
    for (const [user, amount] of listed) add(credited, user, amount);
    report.push({ week, date: new Date(week * 1000).toISOString().slice(0, 10), vote: proposal.id, voteClosed: new Date(proposal.end * 1000).toISOString(), snapshot: proposal.snapshot, pools, credited: sum(listed.values()), creditedToWrongWallets: moved });
    console.log(report.at(-1).date, "funded", formatUnits(sum(Object.values(pools)), 18), "credited", formatUnits(sum(listed.values()), 18), "misplaced", formatUnits(moved, 18));
  }
  return { owed, credited, report };
}

/** All three WETH pools were voted by the Stake DAO delegate alone. */
async function wethWeights() {
  SPACE_TO_CHAIN_ID[APW_SPACE] = "1";
  const proposal = (await getLastClosedProposals(APW_SPACE, 50)).find((p) => p.id === APW_VOTE)!;
  assert.equal(BigInt(proposal.snapshot), APW_SNAPSHOT);
  const votes = await getVoters(APW_VOTE);
  for (const pool of APW_POOLS) assert.deepEqual(votes.filter((vote) => vote.choice[choiceOf(proposal, pool)]).map((vote) => vote.voter), [DELEGATION_ADDRESS]);
  const timestamp = Number((await l1.getBlock({ blockNumber: APW_SNAPSHOT })).timestamp);
  const users = await poolOf(APW_SPACE, timestamp, DELEGATION_ADDRESS, new Set(votes.map((vote) => vote.voter.toLowerCase())));
  const working = await l1.multicall({ allowFailure: false, blockNumber: APW_SNAPSHOT, contracts: users.map((user) => ({ address: APW_GAUGE, abi, functionName: "working_balances", args: [user as Address] }) as const) });
  return new Map(users.map((user, i) => [user, working[i] as bigint]));
}

async function main() {
  const [block, outDir] = process.argv.slice(2);
  assert(/^\d+$/.test(block ?? "") && outDir, "usage: build.ts <baseBlock> <outDir>");
  const at = { blockNumber: BigInt(block) };
  const live = JSON.parse(fs.readFileSync(LIVE, "utf8")) as MerkleData;
  const liveRoot = await l2.readContract({ address: SPECTRA_MERKLE_ADDRESS, abi, functionName: "root", ...at });
  assert.equal(liveRoot, live.merkleRoot, "the published list is not the live one");
  assert.equal(computeRoot(toPairMap(live)), live.merkleRoot);

  const next: Record<string, Record<string, bigint>> = {};
  for (const [user, { tokens }] of Object.entries(live.claims)) for (const [token, { amount }] of Object.entries(tokens)) (next[getAddress(user)] ??= {})[getAddress(token)] = BigInt(amount);

  const { owed, credited, report: weeks } = await sdSpectraOwed();
  for (const [user, amount] of credited) assert.equal(next[getAddress(user)]?.[SD_SPECTRA], amount, `${user}: the live list is not the sum of the weeks`);
  const gaps: Amounts = new Map(), overCredited: any[] = [];
  for (const user of new Set([...owed.keys(), ...credited.keys()])) {
    const gap = (owed.get(user) ?? 0n) - (credited.get(user) ?? 0n);
    if (gap > 0n) gaps.set(user, gap);
    // Below 1e-6 sdSPECTRA the gap is the rounding of the weekly reports.
    if (gap < -(10n ** 12n)) overCredited.push({ account: getAddress(user), excess: -gap });
  }

  const pairs = async (token: string, users: string[]) =>
    (await l2.multicall({ ...at, allowFailure: false, contracts: users.map((user) => ({ address: SPECTRA_MERKLE_ADDRESS, abi, functionName: "claimed", args: [user as Address, token as Address] }) as const) })) as bigint[];
  const tokens = [...new Set([...Object.values(next).flatMap((t) => Object.keys(t)), SD_SPECTRA, WETH])].sort();
  const credits: Record<string, Amounts> = { [SD_SPECTRA]: gaps, [WETH]: await wethWeights() };
  const solvency: any[] = [], rows: any[] = [];
  for (const token of tokens) {
    const users = [...new Set([...Object.keys(next).filter((user) => next[user][token]), ...[...(credits[token]?.keys() ?? [])].map((user) => getAddress(user))])].sort();
    const claimed = await pairs(token, users);
    const [balance, decimals, symbol] = await Promise.all([
      l2.readContract({ address: token as Address, abi: erc20Abi, functionName: "balanceOf", args: [SPECTRA_MERKLE_ADDRESS], ...at }),
      l2.readContract({ address: token as Address, abi: erc20Abi, functionName: "decimals", ...at }),
      l2.readContract({ address: token as Address, abi: erc20Abi, functionName: "symbol", ...at }),
    ]);
    const owedBefore = sum(users.map((user, i) => { const gap = (next[user]?.[token] ?? 0n) - claimed[i]; assert(gap >= 0n, `${user} claimed more than listed`); return gap; }));
    const surplus = balance - owedBefore;
    const share: Amounts = new Map();
    if (credits[token]) split(surplus, credits[token], share);
    let owedAfter = owedBefore;
    for (const [i, user] of users.entries()) {
      const credit = share.get(user.toLowerCase()) ?? 0n;
      if (credit === 0n) continue;
      const before = next[user]?.[token] ?? 0n;
      (next[user] ??= {})[token] = before + credit;
      owedAfter += credit;
      rows.push({ account: user, symbol, token, before, after: before + credit, credit, claimed: claimed[i], claimableAfter: before + credit - claimed[i] });
    }
    assert(owedAfter <= balance, `${symbol} is not covered`);
    solvency.push({ symbol, token, decimals, balance, owedBefore, credited: owedAfter - owedBefore, owedAfter, left: balance - owedAfter });
  }

  const merkle = generateMerkleTree(Object.fromEntries(Object.entries(next).map(([user, t]) => [user, Object.fromEntries(Object.entries(t).map(([token, amount]) => [token, amount.toString()]))])));
  assert.equal(computeRoot(toPairMap(merkle)), merkle.merkleRoot);
  for (const [user, { tokens: t }] of Object.entries(live.claims)) for (const [token, { amount }] of Object.entries(t)) assert(BigInt(merkle.claims[getAddress(user)].tokens[getAddress(token)].amount) >= BigInt(amount), `${user} goes down`);

  rows.sort((a, b) => (a.symbol === b.symbol ? (b.credit > a.credit ? 1 : -1) : a.symbol < b.symbol ? 1 : -1));
  const report = {
    status: "PREPARED, NOT PUBLISHED", chainId: 8453, distributor: SPECTRA_MERKLE_ADDRESS, block, blockHash: (await l2.getBlock(at)).hash, liveRoot, finalRoot: merkle.merkleRoot,
    sdSpectraOwed: sum(gaps.values()), overCredited, solvency, rows, weeks,
  };
  const json = (value: unknown) => JSON.stringify(value, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2) + "\n";
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "sdtkns_merkle_8453.json"), json(merkle));
  fs.writeFileSync(path.join(outDir, "report_8453.json"), json(report));
  console.log("live", liveRoot, "final", merkle.merkleRoot);
  for (const s of solvency) console.log(s.symbol, Object.fromEntries(["balance", "owedBefore", "credited", "owedAfter", "left"].map((key) => [key, formatUnits(s[key], s.decimals)])));
}
main().catch((error) => { console.error(error); process.exit(1); });
