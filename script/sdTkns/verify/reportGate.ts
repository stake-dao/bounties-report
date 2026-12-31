import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseCsv } from "csv-parse/sync";
import { erc20Abi, formatUnits, type PublicClient } from "viem";
import {
  CHAINS_IDS_TO_SHORTS,
  WEEK,
  WETH_CHAIN_IDS,
} from "../../utils/constants";
import { getClient } from "../../utils/getClients";
import { getGaugesInfos, PROTOCOLS_TOKENS } from "../../utils/reportUtils";
import { sendTelegramMessage } from "../../utils/telegramUtils";
import { tokenService } from "../../utils/tokenService";
import { checkSdAttribution } from "./reconstructSdMerkle";
import { claimedSdPull, loadCompletion, settledOutsideReport, type GuardCompletion } from "../../reports/guardCompletion";
import type { SdTransferDestination } from "./reconstructSdMerkle";
import { amountDifference, ATTRIBUTION_DUST_WEI, CSV_ROUNDING_WEI, reportAmount } from "./reportAmounts";
import { verifySourceClaims } from "./reportSources";
import { verifyCurveReportInputs } from "./reportInputs";
import { readOtcLanes, type OtcLane, type OtcLanes } from "./reportOtc";

const REPORTS_DIR = "bounties-reports";
const WEEKLY_DIR = "weekly-bounties";
const SOURCES = ["votemarket_v1", "votemarket_v2"] as const;
const SOURCE_DIR: Record<(typeof SOURCES)[number], string> = {
  votemarket_v1: "votemarket",
  votemarket_v2: "votemarket-v2",
};
const PROTOCOLS = ["curve", "fxn"] as const;
const SWAPS_PIPELINE = { curve: "crv-swaps-guard", fxn: "fxn-swaps-guard" } as const;

export type ReportProtocol = (typeof PROTOCOLS)[number];

export interface VolumeAdvisory {
  protocol: ReportProtocol;
  source: (typeof SOURCES)[number];
  chainId: number;
  token: string;
  wrapped: boolean;
  amount: bigint;
  median: bigint;
}

export interface ReportGateResult {
  id: "R1" | "R2" | "R3" | "R4" | "R5";
  name: string;
  ok: boolean;
  detail: string;
  warnings?: string[];
  advisories?: VolumeAdvisory[];
}

interface Claim {
  gauge?: unknown;
  rewardToken?: unknown;
  amount?: unknown;
  chainId?: number;
  isWrapped?: boolean;
}

interface CsvRow {
  period?: string;
  gaugeName: string;
  gauge: string;
  rewardToken: string;
  rewardAmount: bigint;
  sdAmount: bigint;
  share: bigint;
  file: string;
  lane: "sd" | "otc" | "raw" | "delegation";
}

interface Attribution {
  period?: number;
  protocol?: string;
  aggregator?: string;
  perToken?: Record<string, { sd: number; mappedWeth?: number; mappedNative?: number }>;
  totals: {
    sdInTotal: number;
    sdAssigned: number;
    wethInTotal: number;
    wethOutTotal: number;
  };
  dropped?: { tokensNotSwapped?: string[] };
  txs?: Array<{
    tx?: string;
    wethIn?: number;
    wethOut?: number;
    sdIn?: number;
    nativeOut?: number;
    tokenSd?: Record<string, number>;
    tokenWeth?: Record<string, number>;
    wethBasis?: number;
    nativeShareSd?: number;
  }>;
  cleanupTransactions?: Array<{
    tx?: string;
    sdReceived?: number;
    perTokenSd?: Record<string, number>;
    residualWethConsumed?: Record<string, number>;
  }>;
}

const lc = (value: string) => value.toLowerCase();

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

function sourcePath(period: number, source: (typeof SOURCES)[number]): string {
  return path.join(WEEKLY_DIR, String(period), SOURCE_DIR[source], "claimed_bounties.json");
}

function claimsForProtocol(file: string, protocol: ReportProtocol): Claim[] {
  const data = readJson<Record<string, unknown>>(file);
  const raw = data[protocol];
  if (raw === undefined) return [];
  if (!raw || typeof raw !== "object") throw new Error(`${file}: invalid ${protocol} claims`);
  return Object.values(raw as Record<string, Claim>);
}

function claimedVolumes(file: string, protocol: ReportProtocol): Map<string, bigint> {
  const volumes = new Map<string, bigint>();
  for (const claim of claimsForProtocol(file, protocol)) {
    if (typeof claim.amount !== "string" || !/^\d+$/.test(claim.amount)) {
      throw new Error(`${file} ${protocol} claim has invalid amount`);
    }
    for (const address of [claim.gauge, claim.rewardToken]) {
      if (typeof address !== "string" || !/^0x[0-9a-f]{40}$/i.test(address) || /^0x0{40}$/i.test(address)) {
        throw new Error(`${file} ${protocol} claim has invalid gauge/token`);
      }
    }
    // Wrapped V2 claims carry the mainnet token address under the source chain id.
    const key = `${claim.chainId ?? 1}/${lc(claim.rewardToken as string)}/${claim.isWrapped === true ? "wrapped" : "native"}`;
    volumes.set(key, (volumes.get(key) ?? 0n) + BigInt(claim.amount));
  }
  return volumes;
}

function median(values: bigint[]): bigint {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return (sorted[1] + sorted[2]) / 2n;
}

export function withinVolumeBand(current: bigint, history: bigint[]): boolean {
  if (history.length !== 4) return false;
  // Steady-state zero: no volume now and none across the whole trailing window is a
  // consistently unused source (e.g. a retired platform), not a collapse.
  if (current <= 0n) return history.every((value) => value <= 0n);
  const middle = median(history);
  if (middle <= 0n) return false;
  const difference = current > middle ? current - middle : middle - current;
  return difference * 2n <= middle;
}

export function runR1(period: number, protocols: readonly ReportProtocol[]): ReportGateResult {
  const failures: string[] = [];
  const warnings: string[] = [];
  const advisories: VolumeAdvisory[] = [];
  let checked = 0;
  for (const protocol of protocols) {
    for (const source of SOURCES) {
      const currentFile = sourcePath(period, source);
      if (!existsSync(currentFile)) {
        if (source === "votemarket_v2") failures.push(`${protocol}/${source}: weekly claims file missing`);
        continue;
      }
      const historyFiles = [1, 2, 3, 4].map((back) => sourcePath(period - back * WEEK, source));
      const missingHistory = historyFiles.find((file) => !existsSync(file));
      if (missingHistory) {
        warnings.push(`${protocol}/${source}: historical comparison unavailable (${missingHistory})`);
      }
      const current = claimedVolumes(currentFile, protocol);
      if (!missingHistory) {
        const history = historyFiles.map((file) => claimedVolumes(file, protocol));
        for (const token of new Set([...current.keys(), ...history.flatMap((entry) => [...entry.keys()])])) {
          const value = current.get(token) ?? 0n;
          const trailing = history.map((entry) => entry.get(token) ?? 0n);
          if (!withinVolumeBand(value, trailing)) {
            const [chainId, address, wrapping] = token.split("/");
            advisories.push({ protocol, source, chainId: Number(chainId), token: address, wrapped: wrapping === "wrapped", amount: value, median: median(trailing) });
          }
        }
      }
      checked++;
    }
  }
  return {
    id: "R1",
    name: "Source files",
    ok: failures.length === 0,
    detail: failures.length === 0
      ? `${checked} protocol-source files valid`
      : failures.join("; "),
    warnings,
    advisories,
  };
}

function readCsvRows(period: number, protocol: ReportProtocol, includeOtherLanes = false): CsvRow[] {
  const rows: CsvRow[] = [];
  const files: Array<[string, CsvRow["lane"]]> = [[`${protocol}.csv`, "sd"], [`${protocol}-otc.csv`, "otc"]];
  if (includeOtherLanes) files.push([`raw/${protocol}/${protocol}.csv`, "raw"], [`delegation/${protocol}.csv`, "delegation"]);
  for (const [relative, lane] of files) {
    const file = path.join(REPORTS_DIR, String(period), relative);
    if (!existsSync(file)) continue;
    const parsed = parseCsv(readFileSync(file, "utf8"), {
      columns: true,
      delimiter: ";",
      skip_empty_lines: true,
    }) as Array<Record<string, string>>;
    const priced = lane === "sd" || lane === "otc";
    for (const row of parsed) {
      rows.push({
        period: row.Period,
        gaugeName: (row["Gauge Name"] ?? "").trim().toLowerCase(),
        gauge: lc(row["Gauge Address"] ?? ""),
        rewardToken: lc(row["Reward Address"] ?? ""),
        rewardAmount: reportAmount(row["Reward Amount"], `${file} reward amount`),
        sdAmount: priced ? reportAmount(row["Reward sd Value"], `${file} sd amount`) : 0n,
        share: priced ? reportAmount(row["Share % per Protocol"], `${file} share`) : 0n,
        file,
        lane,
      });
    }
  }
  return rows;
}

type RootGauges = Partial<Record<ReportProtocol, Map<string, string>>>;

function recordUnique(map: Map<string, string>, key: string, address: string) {
  if (!key || !address) return;
  const previous = map.get(key);
  map.set(key, previous === undefined || previous === address ? address : "");
}

function rootGaugeMap(period: number, protocol: ReportProtocol, rows: CsvRow[], roots?: RootGauges): Map<string, string> {
  // Match the generator: only an explicit root → child pair changes an address.
  // Different pools can have identical truncated display names.
  const addresses = roots?.[protocol];
  if (addresses) return addresses;

  // Offline historical checks lack the address book. Only infer unambiguous
  // pairs from the current and four preceding Convex reports.
  const actualByName = new Map<string, string>();
  for (const { gaugeName, gauge } of rows) recordUnique(actualByName, gaugeName, gauge);
  const rootByName = new Map<string, string>();
  for (const back of [0, 1, 2, 3, 4]) {
    const auxiliary = path.join(
      REPORTS_DIR,
      String(period - back * WEEK),
      protocol === "curve" ? "cvx.csv" : "cvx_fxn.csv",
    );
    if (!existsSync(auxiliary)) continue;
    const parsed = parseCsv(readFileSync(auxiliary, "utf8"), {
      columns: true,
      delimiter: ";",
      skip_empty_lines: true,
    }) as Array<Record<string, string>>;
    for (const row of parsed) {
      const name = (row["Gauge Name"] ?? "").trim().toLowerCase();
      const root = lc(row["Gauge Address"] ?? "");
      recordUnique(rootByName, name, root);
    }
  }
  const mapping = new Map<string, string>();
  for (const [name, root] of rootByName) {
    const actual = actualByName.get(name);
    if (actual) recordUnique(mapping, root, actual);
  }
  return new Map([...mapping].filter(([, actual]) => actual));
}

function publishedCompletion(period: number, protocol: ReportProtocol): GuardCompletion | undefined {
  const file = path.join(REPORTS_DIR, String(period), `${protocol}-completion.json`);
  if (!existsSync(file)) return undefined;
  const proof = loadCompletion(file, protocol);
  if (proof.epoch !== period) throw new Error(`${file} does not certify this report`);
  return proof;
}

const provenanceKey = (gauge: string, token: string) => `${lc(gauge)}|${lc(token)}`;

export async function runR2(period: number, protocols: readonly ReportProtocol[], client: PublicClient, completion?: GuardCompletion, otc?: OtcLanes, roots?: RootGauges): Promise<ReportGateResult> {
  const failures: string[] = [];
  const warnings: string[] = [];
  const decimals = new Map<string, number>();
  let rowCount = 0;
  let claimCount = 0;
  let otcCount = 0;
  const reconciles = async (token: string, amount: bigint, matching: CsvRow[]) => {
    if (!decimals.has(token)) decimals.set(token, await client.readContract({ address: token as `0x${string}`, abi: erc20Abi, functionName: "decimals" }));
    const scale = 10n ** BigInt(decimals.get(token)!);
    const reported = matching.reduce((sum, row) => sum + row.rewardAmount, 0n);
    return amountDifference(reported * scale, amount * 10n ** 18n) <= BigInt(matching.length) * CSV_ROUNDING_WEI * scale;
  };
  // Units carried in from the previous epoch sell on this epoch's lane and
  // their proceeds follow this epoch's rows of the token: the previous
  // epoch's gauges are not re-credited. Say so where the report is read.
  for (const [token, amount] of Object.entries(completion?.carryIn ?? {})) {
    if (BigInt(amount) > 0n) warnings.push(`${token}: ${amount} carried in from the previous epoch, proceeds attributed to this epoch's gauges`);
  }
  for (const protocol of protocols) {
    const rows = readCsvRows(period, protocol, true);
    if (!rows.some((row) => row.lane === "sd")) failures.push(`${protocol}: sd report missing or empty`);
    const gaugeMap = rootGaugeMap(period, protocol, rows, roots);
    // A claim the completion check carried over or purged in full has no row:
    // the report drops it as not swapped.
    const proof = completion ?? publishedCompletion(period, protocol);
    for (const [token, amount] of Object.entries(proof?.remaining ?? {})) {
      warnings.push(`${protocol}/${token}: ${amount} base units carried forward (${proof!.remainingReasons![token]}); excluded from this week's distribution`);
    }
    const carried = new Set(Object.entries(proof?.expected ?? {})
      .filter(([token, amount]) => settledOutsideReport(proof!, token, amount))
      .map(([token]) => lc(token)));
    const rowKeys = new Set<string>();
    for (const row of rows) {
      if (row.period && Number(row.period) !== period) {
        failures.push(`${protocol} OTC row has period ${row.period}, expected ${period}`);
      }
      if (row.lane === "otc") continue;
      rowKeys.add(provenanceKey(row.gauge, row.rewardToken));
      rowCount++;
    }

    const claims: Claim[] = [];
    for (const source of SOURCES) {
      const file = sourcePath(period, source);
      if (existsSync(file)) claims.push(...claimsForProtocol(file, protocol));
    }
    const claimKeys = new Set<string>();
    const claimed = new Map<string, bigint>();
    for (const claim of claims) {
      if (typeof claim.gauge !== "string" || typeof claim.rewardToken !== "string") {
        failures.push(`${protocol} claim missing gauge or rewardToken`);
        continue;
      }
      const gauge = gaugeMap.get(lc(claim.gauge)) ?? claim.gauge;
      if (claim.chainId && claim.chainId !== 1 && claim.isWrapped !== true) {
        warnings.push(`${protocol}: ${claim.chainId}/${claim.rewardToken} is outside the Ethereum sd report`);
        continue;
      }
      const key = provenanceKey(gauge, claim.rewardToken);
      if (typeof claim.amount !== "string" || !/^\d+$/.test(claim.amount)) throw new Error(`${key}: invalid claim amount`);
      claimKeys.add(key);
      claimed.set(key, (claimed.get(key) ?? 0n) + BigInt(claim.amount));
      claimCount++;
    }

    for (const key of rowKeys) {
      if (!claimKeys.has(key)) failures.push(`${protocol} CSV row has no raw claim: ${key}`);
    }
    for (const key of claimKeys) {
      const token = key.split("|")[1];
      const matching = rows.filter((row) => row.lane !== "otc" && provenanceKey(row.gauge, row.rewardToken) === key);
      if (!matching.length) {
        if (carried.has(lc(token))) continue;
        failures.push(`${protocol} raw claim has no report allocation: ${key}`);
        continue;
      }
      if (!await reconciles(token, claimed.get(key)!, matching)) failures.push(`${protocol} reward amount differs from claims: ${key}`);
    }

    // OTC rows account for registry releases, not votemarket claims. The
    // weekly report is verified before the OTC report exists.
    const otcRows = rows.filter((row) => row.lane === "otc");
    const released = new Map<string, bigint>();
    for (const withdrawal of otc?.[protocol]?.withdrawals ?? []) {
      const key = provenanceKey(gaugeMap.get(withdrawal.gauge) ?? withdrawal.gauge, withdrawal.token);
      released.set(key, (released.get(key) ?? 0n) + withdrawal.amount);
    }
    const otcReport = existsSync(path.join(REPORTS_DIR, String(period), `${protocol}-otc.csv`));
    for (const key of new Set([...otcRows.map((row) => provenanceKey(row.gauge, row.rewardToken)), ...released.keys()])) {
      const matching = otcRows.filter((row) => provenanceKey(row.gauge, row.rewardToken) === key);
      if (!released.has(key)) failures.push(`${protocol} OTC row has no registry withdrawal: ${key}`);
      else if (!matching.length && completion && !otcReport) warnings.push(`${protocol}: OTC withdrawal ${key} awaits the OTC report`);
      else if (!matching.length) failures.push(`${protocol} OTC withdrawal has no report row: ${key}`);
      else if (!await reconciles(key.split("|")[1], released.get(key)!, matching)) failures.push(`${protocol} OTC reward amount differs from the registry withdrawal: ${key}`);
      else otcCount += matching.length;
    }
  }
  return {
    id: "R2",
    name: "Claim amounts",
    ok: failures.length === 0,
    detail: failures.length === 0 ? `${rowCount} rows reconcile with ${claimCount} claimed bounties${otcCount ? `, ${otcCount} OTC rows with registry withdrawals` : ""}` : failures.join("; "),
    warnings,
  };
}

// The guard lane sells from Botmarket straight into the SwapExecutor, never
// through the vault: its quantities are proven by the completion, and once
// published by that proof for as long as the files it certified are unchanged.
export async function verifyCurveInputs(period: number, client: PublicClient, completion?: GuardCompletion): Promise<string> {
  if (completion) return "";
  const published = path.join(REPORTS_DIR, String(period), "curve-completion.json");
  if (!existsSync(published)) return `; ${await verifyCurveReportInputs(period, client)} Curve token quantities consumed by attributed conversions`;
  const proof = loadCompletion(published, "curve") as GuardCompletion & { outputs?: Record<string, string | null> };
  if (proof.epoch !== period || !proof.outputs) throw new Error(`${published} does not certify this report`);
  for (const [file, hash] of Object.entries(proof.outputs)) {
    const actual = existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null;
    if (actual !== hash) throw new Error(`${file} changed since its Guard completion was published`);
  }
  return "; Curve token quantities proven by the published Guard completion";
}

async function runR3(
  period: number,
  protocols: readonly ReportProtocol[],
  client: PublicClient,
  destination: SdTransferDestination,
  completion?: GuardCompletion,
  otc?: OtcLanes,
): Promise<ReportGateResult> {
  await checkSdAttribution(period, client, protocols, destination, completion, otc);
  const details: string[] = [];
  for (const protocol of protocols) {
    const attr = readJson<Attribution>(
      path.join(REPORTS_DIR, String(period), `${protocol}-attribution.json`),
    );
    if (amountDifference(reportAmount(attr.totals.sdInTotal, "sdInTotal"), reportAmount(attr.totals.sdAssigned, "sdAssigned")) > ATTRIBUTION_DUST_WEI * BigInt(1 + Object.keys(attr.perToken ?? {}).length)) {
      throw new Error(
        `${protocol}: sdInTotal=${attr.totals.sdInTotal}, sdAssigned=${attr.totals.sdAssigned}`,
      );
    }
    details.push(`${protocol} assigned=${attr.totals.sdAssigned}`);
  }
  return { id: "R3", name: "Swap conservation", ok: true, detail: details.join("; ") };
}

// Mirrors processOTCReport: released sd is delivered as is; released native
// and WETH share the rest of the swap's sd, native at the swap's conversion rate.
function otcAllocationFailures(protocol: ReportProtocol, rows: CsvRow[], lane: OtcLane | undefined, gaugeMap: Map<string, string>): string[] {
  const failures: string[] = [];
  const sd = lc(PROTOCOLS_TOKENS[protocol].sdToken);
  const native = lc(PROTOCOLS_TOKENS[protocol].native);
  const weth = lc(WETH_CHAIN_IDS[1]);
  const withdrawals = lane?.withdrawals ?? [];
  const released = (token: string) => withdrawals.filter((entry) => entry.token === token).reduce((sum, entry) => sum + entry.amount, 0n);
  const nativeIn = lane?.nativeIn ?? 0n;
  const converted = [...(lane?.delivered.values() ?? [])].reduce((sum, amount) => sum + amount, 0n) - released(sd);
  const fromWeth = nativeIn > released(native) ? nativeIn - released(native) : 0n;
  const expected = new Map<string, bigint>();
  for (const entry of withdrawals) {
    const value = entry.token === sd ? entry.amount
      : nativeIn === 0n || converted <= 0n || entry.amount === 0n ? 0n
      : entry.token === native ? entry.amount * converted / nativeIn
      : entry.token === weth ? entry.amount * fromWeth * converted / (released(weth) * nativeIn)
      : 0n;
    const key = provenanceKey(gaugeMap.get(entry.gauge) ?? entry.gauge, entry.token);
    expected.set(key, (expected.get(key) ?? 0n) + value);
  }
  const dust = ATTRIBUTION_DUST_WEI * BigInt(withdrawals.length + 1);
  for (const [key, value] of expected) {
    const matching = rows.filter((row) => provenanceKey(row.gauge, row.rewardToken) === key);
    const reported = matching.reduce((sum, row) => sum + row.sdAmount, 0n);
    if (matching.length && amountDifference(reported, value) > dust + CSV_ROUNDING_WEI * BigInt(matching.length)) failures.push(`${protocol}/${key}: OTC allocation differs from the registry withdrawal`);
  }
  const shared = rows.filter((row) => row.rewardToken !== sd && row.rewardToken !== native);
  const base = shared.reduce((sum, row) => sum + row.sdAmount, 0n);
  for (const row of rows) {
    const share = base > 0n && shared.includes(row) ? row.sdAmount * 100n * 10n ** 18n / base : 0n;
    const rounding = base > 0n ? CSV_ROUNDING_WEI * BigInt(rows.length + 1) * 100n * 10n ** 18n / base : 0n;
    if (row.share > 100n * 10n ** 18n || amountDifference(row.share, share) > 5n * 10n ** 15n + rounding) failures.push(`${protocol}/${row.gauge}: printed OTC share differs from allocation`);
  }
  return failures;
}

export function runR4(
  period: number,
  protocols: readonly ReportProtocol[],
  completion?: GuardCompletion,
  otc?: OtcLanes,
  roots?: RootGauges,
): ReportGateResult {
  const failures: string[] = [];
  let batches = 0;
  let otcCount = 0;
  for (const protocol of protocols) {
    const attribution = readJson<Attribution>(
      path.join(REPORTS_DIR, String(period), `${protocol}-attribution.json`),
    );
    if (attribution.period !== period || attribution.protocol !== protocol) failures.push(`${protocol}: attribution period/protocol mismatch`);
    const reportRows = readCsvRows(period, protocol);
    const rows = reportRows.filter((row) => row.lane === "sd");
    const otcRows = reportRows.filter((row) => row.lane === "otc");
    const otherRows = readCsvRows(period, protocol, true).filter((row) => row.lane === "raw" || row.lane === "delegation");
    const gaugeMap = rootGaugeMap(period, protocol, [...reportRows, ...otherRows], roots);
    failures.push(...otcAllocationFailures(protocol, otcRows, otc?.[protocol], gaugeMap));
    otcCount += otcRows.length;
    const rawWeights = new Map<string, bigint>();
    for (const source of SOURCES) {
      const file = sourcePath(period, source);
      if (source === "votemarket_v1" && !existsSync(file)) continue;
      for (const claim of claimsForProtocol(file, protocol)) {
        if (claim.chainId && claim.chainId !== 1 && claim.isWrapped !== true) continue;
        if (typeof claim.gauge !== "string" || typeof claim.rewardToken !== "string" || typeof claim.amount !== "string" || !/^\d+$/.test(claim.amount)) throw new Error(`${protocol}: invalid claim`);
        const key = provenanceKey(gaugeMap.get(lc(claim.gauge)) ?? claim.gauge, claim.rewardToken);
        rawWeights.set(key, (rawWeights.get(key) ?? 0n) + BigInt(claim.amount));
      }
    }
    if (!rows.length) failures.push(`${protocol}: report missing or empty`);
    const budgets = new Map<string, bigint>();
    const transactions = new Set<string>();
    const native = lc(PROTOCOLS_TOKENS[protocol].native);
    for (const tx of attribution.txs ?? []) {
      const basis = reportAmount(tx.wethBasis ?? 0, "WETH basis");
      if (basis === 0n) continue;
      const nativeSd = reportAmount(tx.nativeShareSd ?? 0, "native sd amount");
      const remaining = reportAmount(tx.sdIn, "sd received amount") - nativeSd;
      const weights = Object.entries(tx.tokenWeth ?? {});
      const sum = weights.reduce((total, [, value]) => total + reportAmount(value, "WETH weight"), 0n);
      if (remaining < 0n || amountDifference(sum, basis) > ATTRIBUTION_DUST_WEI * BigInt(weights.length + 1)) failures.push(`${protocol}/${tx.tx}: WETH attribution basis mismatch`);
      for (const token of new Set([...weights.map(([token]) => token), ...Object.keys(tx.tokenSd ?? {})])) {
        const expected = remaining * reportAmount(tx.tokenWeth?.[token] ?? 0, "token WETH weight") / basis + (lc(token) === native ? nativeSd : 0n);
        const actual = reportAmount(tx.tokenSd?.[token] ?? 0, "token sd amount");
        if (amountDifference(actual, expected) > ATTRIBUTION_DUST_WEI * BigInt(weights.length + 1)) failures.push(`${protocol}/${tx.tx}/${token}: conversion share differs from WETH input weight`);
      }
    }
    const allocations = [
      ...(attribution.txs ?? []).map((tx) => ({ tx: tx.tx, received: tx.sdIn, tokens: tx.tokenSd })),
      ...(attribution.cleanupTransactions ?? []).map((tx) => ({ tx: tx.tx, received: tx.sdReceived, tokens: tx.perTokenSd })),
    ];
    let receivedTotal = 0n;
    for (const allocation of allocations) {
      const hash = lc(allocation.tx ?? "");
      if (!/^0x[0-9a-f]{64}$/.test(hash) || transactions.has(hash)) failures.push(`${protocol}: invalid/duplicate transaction ${hash}`);
      transactions.add(hash);
      const received = reportAmount(allocation.received, `${hash} received amount`);
      const tokens = Object.entries(allocation.tokens ?? {});
      let assigned = 0n;
      for (const [token, value] of tokens) {
        const amount = reportAmount(value, `${hash}/${token} assigned amount`);
        assigned += amount;
        budgets.set(lc(token), (budgets.get(lc(token)) ?? 0n) + amount);
      }
      if (amountDifference(received, assigned) > ATTRIBUTION_DUST_WEI * BigInt(tokens.length + 1)) failures.push(`${protocol}/${hash}: converted proceeds not fully allocated`);
      receivedTotal += received;
      batches++;
    }
    const dust = ATTRIBUTION_DUST_WEI * BigInt(allocations.length + 1);
    if (amountDifference(receivedTotal, reportAmount(attribution.totals.sdInTotal, "sdInTotal")) > dust) failures.push(`${protocol}: transaction proceeds differ from sdInTotal`);
    if (completion) {
      const proceeds = new Map<string, bigint>([[native, BigInt(completion.nativeFunded)]]);
      for (const tx of completion.transactions) {
        for (const swap of tx.swaps) {
          const token = lc(swap.sellToken);
          proceeds.set(token, (proceeds.get(token) ?? 0n) + BigInt(swap.amountOut));
        }
      }
      const totalNative = [...proceeds.values()].reduce((sum, amount) => sum + amount, 0n);
      // Claimed sd pulled from the votemarket recipient is delivered as is to
      // the sd-denominated claims; the rest is shared as converted proceeds.
      const sd = lc(PROTOCOLS_TOKENS[protocol].sdToken);
      const pulled = claimedSdPull(completion);
      const converted = BigInt(completion.sdDelivered) - pulled;
      for (const token of new Set([...proceeds.keys(), ...budgets.keys(), ...(pulled > 0n ? [sd] : [])])) {
        const expected = token === sd ? pulled : totalNative > 0n ? converted * (proceeds.get(token) ?? 0n) / totalNative : 0n;
        if (amountDifference(budgets.get(token) ?? 0n, expected) > dust) failures.push(`${protocol}/${token}: token budget differs from confirmed ${protocol.toUpperCase()} proceeds`);
      }
    }
    for (const token of new Set([...budgets.keys(), ...Object.keys(attribution.perToken ?? {}).map(lc), ...rows.map((row) => row.rewardToken)])) {
      const budget = budgets.get(token) ?? 0n;
      const summary = reportAmount(attribution.perToken?.[token]?.sd ?? 0, `${token} budget`);
      // Catchup reports append their allocations separately from the base perToken summary.
      const cleanup = (attribution.cleanupTransactions ?? []).reduce((sum, tx) => sum + reportAmount(tx.perTokenSd?.[token] ?? 0, `${token} cleanup amount`), 0n);
      const matching = rows.filter((row) => row.rewardToken === token);
      const reported = matching.reduce((sum, row) => sum + row.sdAmount, 0n);
      const tolerance = dust + CSV_ROUNDING_WEI * BigInt(matching.length);
      if (amountDifference(budget, summary + cleanup) > dust) failures.push(`${protocol}/${token}: token budget differs from transaction allocations`);
      if (amountDifference(budget, reported) > tolerance) failures.push(`${protocol}/${token}: report weight differs from proceeds (expected ${formatUnits(budget, 18)}, reported ${formatUnits(reported, 18)})`);
      const gauges = [...new Set(matching.map((row) => row.gauge))];
      const splitLane = otherRows.some((row) => row.rewardToken === token);
      const weights = gauges.map((gauge) => splitLane
        ? matching.filter((row) => row.gauge === gauge).reduce((sum, row) => sum + row.rewardAmount, 0n)
        : rawWeights.get(provenanceKey(gauge, token)) ?? 0n);
      const totalClaims = weights.reduce((sum, value) => sum + value, 0n);
      for (const [index, gauge] of gauges.entries()) {
        const expected = totalClaims > 0n ? budget * weights[index] / totalClaims : 0n;
        const actual = matching.filter((row) => row.gauge === gauge).reduce((sum, row) => sum + row.sdAmount, 0n);
        // Split lanes use CSV quantities, independently reconciled to claims by R2.
        const weightRounding = splitLane && totalClaims > 0n ? budget * CSV_ROUNDING_WEI * BigInt(matching.length + 1) / totalClaims : 0n;
        if (amountDifference(actual, expected) > tolerance + weightRounding) failures.push(`${protocol}/${gauge}/${token}: gauge allocation weight differs from claim weight`);
      }
    }
    for (const file of new Set(rows.map((row) => row.file))) {
      const fileRows = rows.filter((row) => row.file === file);
      const total = fileRows.reduce((sum, row) => sum + row.sdAmount, 0n);
      for (const row of fileRows) {
        const expected = total > 0n ? row.sdAmount * 100n * 10n ** 18n / total : 0n;
        const rounding = total > 0n ? CSV_ROUNDING_WEI * BigInt(fileRows.length + 1) * 100n * 10n ** 18n / total : 0n;
        if (row.share > 100n * 10n ** 18n || amountDifference(row.share, expected) > 5n * 10n ** 15n + rounding) failures.push(`${protocol}/${row.gauge}: printed share differs from allocation`);
      }
    }
  }
  return {
    id: "R4",
    name: "Allocation weights",
    ok: failures.length === 0,
    detail: failures.length === 0 ? `${batches} conversions reconcile with token budgets, gauge weights and printed shares${otcCount ? `; ${otcCount} OTC rows follow their swap` : ""}` : failures.join("; "),
  };
}

export function wethResidual(attribution: Attribution, cleanupWeth?: number): number {
  const settled = cleanupWeth ?? (attribution.cleanupTransactions ?? []).reduce(
    (sum, cleanup) => sum + Object.values(cleanup.residualWethConsumed ?? {}).reduce((inner, value) => inner + value, 0),
    0,
  );
  const raw = attribution.totals.wethInTotal - attribution.totals.wethOutTotal;
  return raw - settled;
}

export async function runR5(
  period: number,
  protocols: readonly ReportProtocol[],
  wethUsd: number,
  client?: PublicClient,
): Promise<ReportGateResult> {
  const failures: string[] = [];
  const details: string[] = [];
  for (const protocol of protocols) {
    const attribution = readJson<Attribution>(
      path.join(REPORTS_DIR, String(period), `${protocol}-attribution.json`),
    );
    for (const field of ["wethInTotal", "wethOutTotal"] as const) {
      const txField = field === "wethInTotal" ? "wethIn" : "wethOut";
      const sum = (attribution.txs ?? []).reduce((total, tx) => total + reportAmount(tx[txField], txField), 0n);
      if (amountDifference(sum, reportAmount(attribution.totals[field], field)) > ATTRIBUTION_DUST_WEI * BigInt(1 + (attribution.txs?.length ?? 0))) failures.push(`${protocol}: ${field} differs from transaction ledger`);
    }
    let cleanupWeth = 0n;
    for (const cleanup of attribution.cleanupTransactions ?? []) {
      if (!cleanup.tx || !attribution.aggregator) throw new Error(`${protocol}: cleanup transaction/aggregator missing`);
      const receipt = await (client ?? await getClient(1)).getTransactionReceipt({ hash: cleanup.tx as `0x${string}` });
      if (receipt.status !== "success") throw new Error(`${protocol}: cleanup transaction failed`);
      // Legacy catchups recorded native-token basis under residualWethConsumed.
      // Only real WETH transfers may settle the WETH ledger.
      for (const log of receipt.logs) {
        if (lc(log.address) !== lc(WETH_CHAIN_IDS[1]) || log.topics[0] !== "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef") continue;
        if (lc(`0x${log.topics[1]?.slice(-40)}`) === lc(attribution.aggregator)) cleanupWeth += BigInt(log.data);
        if (lc(`0x${log.topics[2]?.slice(-40)}`) === lc(attribution.aggregator)) cleanupWeth -= BigInt(log.data);
      }
    }
    const residual = wethResidual(attribution, Number(formatUnits(cleanupWeth, 18)));
    const usd = Math.abs(residual) * wethUsd;
    if (!Number.isFinite(usd) || usd >= 50) failures.push(`${protocol}: residual=${residual} WETH ($${usd})`);
    else details.push(`${protocol}=$${usd.toFixed(4)}`);
  }
  return {
    id: "R5",
    name: "WETH ledger",
    ok: failures.length === 0,
    detail: failures.length === 0 ? `${details.join("; ")} residual (<$50 each)` : failures.join("; "),
  };
}

async function wethUsdPrice(): Promise<number> {
  const response = await fetch(
    `https://coins.llama.fi/prices/current/ethereum:${lc(WETH_CHAIN_IDS[1])}`,
  );
  if (!response.ok) throw new Error(`WETH price HTTP ${response.status}`);
  const body = await response.json() as { coins?: Record<string, { price?: unknown }> };
  const value = Object.values(body.coins ?? {})[0]?.price;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error("WETH price response is invalid");
  }
  return value;
}

async function runCheck(
  id: ReportGateResult["id"],
  name: string,
  callback: () => ReportGateResult | Promise<ReportGateResult>,
): Promise<ReportGateResult> {
  try {
    return await callback();
  } catch (error) {
    // Viem's full message includes RPC URLs, which can contain credentials.
    const rpcError = error as { shortMessage?: string; details?: string };
    const detail = rpcError?.shortMessage
      ? `${rpcError.shortMessage}${rpcError.details ? ` ${rpcError.details}` : ""}`
      : error instanceof Error ? error.message : String(error);
    return { id, name, ok: false, detail };
  }
}

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// Bound before escaping, so an HTML entity is never split.
const bound = (value: string, max: number) => escapeHtml(value.length > max ? `${value.slice(0, max)}… (see job log)` : value);

function formatAmount(value: bigint, decimals: number): string {
  return Number(formatUnits(value, decimals)).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

async function formatAdvisories(advisories: VolumeAdvisory[]): Promise<string[]> {
  const groups = new Map<string, VolumeAdvisory[]>();
  for (const advisory of advisories) {
    const key = `${advisory.protocol} · ${advisory.source} · ${CHAINS_IDS_TO_SHORTS[advisory.chainId] ?? advisory.chainId}`;
    groups.set(key, [...(groups.get(key) ?? []), advisory]);
  }
  const blocks: string[] = [];
  for (const [group, entries] of groups) {
    const rows: string[] = [];
    const absent: string[] = [];
    for (const entry of entries) {
      const info = await tokenService.getTokenByAddress(entry.token, entry.wrapped ? "1" : String(entry.chainId));
      const symbol = info?.symbol ?? entry.token;
      const decimals = info?.decimals ?? 18;
      if (entry.amount === 0n) {
        absent.push(symbol);
        continue;
      }
      const change = entry.median === 0n
        ? "new"
        : `${(Number(entry.amount) / Number(entry.median)).toFixed(2)}× (${formatAmount(entry.median, decimals)})`;
      rows.push(`  ${symbol.padEnd(8)} ${formatAmount(entry.amount, decimals).padStart(14)}   ${change}`);
    }
    if (absent.length) rows.push(`  absent: ${absent.join(", ")}`);
    // A <pre> block is never split across messages; an oversize one is cut whole.
    blocks.push(`<pre>${bound([group, ...rows].join("\n"), 3900)}</pre>`);
  }
  return blocks;
}

export async function formatReportGateMessages(
  period: number,
  protocols: readonly ReportProtocol[],
  results: ReportGateResult[],
): Promise<string[]> {
  const date = new Date(period * 1000).toISOString().slice(0, 10);
  const passed = results.filter((result) => result.ok).length;
  const chunks = [
    `<b>sdToken report gate</b> · ${period} (${date}) · ${protocols.join(", ")}`,
    ...results.flatMap((result) => [
      `${result.ok ? "✅" : "❌"} ${result.id} ${result.name} — ${bound(result.detail, 600)}`,
      ...[...new Set(result.warnings ?? [])].map((warning) => `⚠️ ${result.id}: ${bound(warning, 600)}`),
    ]),
    `<b>${passed}/${results.length} ${passed === results.length ? "PASS" : "FAIL"}</b>`,
  ];
  const advisories = results.flatMap((result) => result.advisories ?? []);
  if (advisories.length) {
    chunks.push("", "<b>Volume advisories</b> (vs 4-week median, ±50%)", ...(await formatAdvisories(advisories)));
  }
  const messages = [""];
  for (const chunk of chunks) {
    if (messages[messages.length - 1].length + chunk.length + 1 > 4000) messages.push(chunk);
    else messages[messages.length - 1] += messages[messages.length - 1] ? `\n${chunk}` : chunk;
  }
  return messages;
}

async function runReportChecks(
  period: number,
  protocols: readonly ReportProtocol[],
  destination: SdTransferDestination,
  completion: GuardCompletion | undefined,
): Promise<ReportGateResult[]> {
  const checks: ReportGateResult[] = [];
  const clientPromise = getClient(1);
  let otcLanes: Promise<OtcLanes> | undefined;
  const otc = async () => otcLanes ??= readOtcLanes(period, protocols, await clientPromise);
  const roots: RootGauges = Object.fromEntries(await Promise.all(protocols.map(async (protocol) => [
    protocol,
    new Map((await getGaugesInfos(protocol)).filter((gauge) => gauge.actualGauge).map((gauge) => [lc(gauge.address), lc(gauge.actualGauge!)])),
  ])));
  checks.push(await runCheck("R2", "Claim amounts", async () => {
    const client = await clientPromise;
    const result = await runR2(period, protocols, client, completion, await otc(), roots);
    if (result.ok && protocols.includes("curve")) result.detail += await verifyCurveInputs(period, client, completion);
    return result;
  }));
  checks.push(await runCheck("R3", "Swap conservation", async () => runR3(period, protocols, await clientPromise, destination, completion, await otc())));
  checks.push(await runCheck("R4", "Allocation weights", async () => runR4(period, protocols, completion, await otc(), roots)));
  checks.push(await runCheck("R5", "WETH ledger", async () => {
    const residuals = protocols.map((protocol) => wethResidual(readJson<Attribution>(path.join(REPORTS_DIR, String(period), `${protocol}-attribution.json`))));
    const price = residuals.every((value) => Math.abs(value) < 0.0005) ? 100_000 : await wethUsdPrice();
    return runR5(period, protocols, price, await clientPromise);
  }));
  return checks;
}

export function missingReportFiles(period: number, protocols: readonly ReportProtocol[]): string[] {
  return protocols
    .flatMap((protocol) => [`${protocol}.csv`, `${protocol}-attribution.json`])
    .filter((file) => !existsSync(path.join(REPORTS_DIR, String(period), file)));
}

async function main(): Promise<void> {
  const period = Number(argValue("--period"));
  if (!Number.isInteger(period) || period <= 0) throw new Error("Usage: reportGate.ts --period <timestamp> [--protocol curve|fxn] [--sd-destination botmarket|distributor] [--notify-only]");
  const requested = argValue("--protocol");
  if (requested && !PROTOCOLS.includes(requested as ReportProtocol)) throw new Error(`unsupported protocol ${requested}`);
  const protocols: readonly ReportProtocol[] = requested ? [requested as ReportProtocol] : PROTOCOLS;
  const destination = argValue("--sd-destination") ?? "botmarket";
  if (destination !== "botmarket" && destination !== "distributor") {
    throw new Error("--sd-destination must be botmarket or distributor");
  }
  const notifyOnly = process.argv.includes("--notify-only");
  const completionPath = argValue("--completion");
  const completion = completionPath ? loadCompletion(completionPath, requested) : undefined;
  if (completion && (!requested || completion.epoch !== period || destination !== "botmarket" || notifyOnly)) {
    throw new Error("A completion proof requires a blocking weekly gate for its protocol, the same epoch and the Botmarket destination");
  }
  const results: ReportGateResult[] = [];
  results.push(await runCheck("R1", "Source completeness", async () => {
    const result = runR1(period, protocols);
    if (!result.ok) return result;
    const claims = await verifySourceClaims(period, protocols);
    return { ...result, name: "Source completeness", detail: `${claims} claims match on-chain events` };
  }));
  const missing = missingReportFiles(period, protocols);
  if (missing.length) {
    const pipelines = protocols.map((protocol) => SWAPS_PIPELINE[protocol]).join(" / ");
    results.push({ id: "R2", name: "Report published", ok: false, detail: `${missing.join(", ")} not published — the ${pipelines} report step has not run; R2–R5 skipped` });
  } else {
    results.push(...await runReportChecks(period, protocols, destination, completion));
  }

  const messages = await formatReportGateMessages(period, protocols, results);
  console.log(messages.join("\n").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));

  if (notifyOnly) {
    for (const message of messages) await sendTelegramMessage(message, "HTML");
  } else if (results.some((result) => !result.ok)) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[FAIL] setup — ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
