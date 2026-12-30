/**
 * Distribution verification orchestrator.
 *
 * Runs verification scripts as subprocesses, builds a prompt
 * from their output, and delegates analysis to any LLMClient.
 *
 * Fast mode  : verifyDistribution.ts + verifyRewardFlow.ts  (~5s, no network)
 * Deep mode  : + RPC/parquet delegation scripts             (~2-3 min)
 *
 * All public exports are plain functions — no class, no state.
 */

import { spawnSync } from "child_process";
import * as path from "path";
import type { LLMClient } from "../utils/llmClient";
import {
  buildScriptCommands,
  sanitizeGateDiagnostic,
} from "./verificationScripts";
import type {
  InvariantTarget,
  Protocol,
} from "./verificationScripts";
export type { Protocol } from "./verificationScripts";

const PROJECT_ROOT = path.join(__dirname, "../../");
const MAX_BUFFER = 10 * 1024 * 1024;
/** Per-script wall-clock cap — a hung child (stalled RPC/HTTP) is killed, not waited on forever. */
const SCRIPT_TIMEOUT_MS = 5 * 60 * 1000;

// ── Types ─────────────────────────────────────────────────────────────────────

export type Verdict = "pass" | "fail" | "warning";

/** Which distribution run dispatched this verification (authoritative,
 *  supplied by the pipeline — replaces day-of-week inference in prompts). */
export type RunType = "voters" | "delegators";

export interface ScriptResult {
  label: string;
  output: string;
  exitCode: number;
  /** Deterministic gate script: a non-zero exit fails the verdict outright. */
  gate?: boolean;
}

export interface VerificationResult {
  verdict: Verdict;
  summary: string;
  issues: string[];
  scripts: ScriptResult[];
  /** Optional per-script metric notes extracted by the LLM (key = script label). */
  scriptNotes?: Record<string, string>;
  /** LLM self-assessed confidence in verdict (0.0–1.0). */
  confidence?: number;
  /** Cross-script consistency notes surfaced by the LLM. */
  crossCheckNotes?: string[];
  /** Per-chain verdict breakdown (e.g. { mainnet: "pass", base: "warning" }). */
  chainStatus?: Record<string, Verdict>;
  /** Week A or B detected from proposalId comparison. */
  weekContext?: "A" | "B" | "unknown";
}

export interface ModelVerdict {
  model: string;
  verdict: Verdict | null;
  summary?: string;
  issues?: string[];
  scriptNotes?: Record<string, string>;
  confidence?: number;
  crossCheckNotes?: string[];
  chainStatus?: Record<string, Verdict>;
  weekContext?: "A" | "B" | "unknown";
  error?: string;
  ms: number;
}

export interface SnapshotProposal {
  label: string;
  space: string;
  proposalId: string;
}

/** Metadata extracted from week files / Snapshot API — passed to report formatters. */
export interface VerifyMetadata {
  timestamp: number;
  /** Snapshot proposals resolved for this verification run. */
  snapshotProposals?: SnapshotProposal[];
  /** Git HEAD short SHA at time of verification. */
  commitSha?: string;
}

export interface ConsensusResult extends VerificationResult {
  modelVerdicts: ModelVerdict[];
  consensusMethod: "unanimous" | "majority" | "script-only" | "insufficient-models";
}

// ── Internal helpers ──────────────────────────────────────────────────────────

function spawnScript(relPath: string, args: string[]): ScriptResult {
  const result = spawnSync("pnpm", ["tsx", relPath, ...args], {
    cwd: PROJECT_ROOT,
    encoding: "utf-8",
    maxBuffer: MAX_BUFFER,
    timeout: SCRIPT_TIMEOUT_MS,
    stdio: ["inherit", "pipe", "pipe"],
  });
  const out = result.stdout ?? "";
  const err = result.stderr ?? "";
  const timedOut =
    (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const tail = timedOut
    ? `\n[timeout] killed after ${SCRIPT_TIMEOUT_MS / 1000}s`
    : "";
  return {
    label: relPath,
    output: ((err ? `${out}\n[stderr]\n${err}` : out) + tail).trim(),
    exitCode: timedOut ? 124 : result.status ?? 1,
  };
}

// ── Public functions ──────────────────────────────────────────────────────────

/**
 * Run all verification scripts and return their raw outputs.
 * Call this once and reuse `scripts` across multiple model calls.
 */
export function runScripts(
  timestamp: number,
  protocol: Protocol,
  invariantTarget: InvariantTarget = "both"
): ScriptResult[] {
  return buildScriptCommands(timestamp, protocol, invariantTarget)
    .map((s) => {
      console.log(`  → ${s.path}${s.note ? ` [${s.note}]` : ""}`);
      const r = spawnScript(s.path, s.args);
      r.label = s.label;
      r.gate = s.gate;
      return r;
    });
}

/**
 * Optional domain-specific context injected into the LLM prompt per protocol.
 * Keeps protocol-specific knowledge out of the generic prompt template.
 * Add an entry here when a new protocol has known triage rules or quirks.
 */
const PROTOCOL_CONTEXT: Partial<Record<Protocol, string>> = {
  bounties: `Bounties report triage rules:
- ⚠️  "frax attribution not present" → expected (frax is OTC-only, no aggregator swap)
- ⚠️  "dropped token" (ORDER mismatch) → usually a cross-chain token (e.g. Base USDC) that can't be swapped by the mainnet aggregator; classify as warning unless the token has no CSV entry at all
- ❌  "gauge in claimed_bounties but NOT in any CSV" → CRITICAL: bounty claimed on-chain but not distributed
- ❌  "sdInTotal mismatch > 0.5%" → CRITICAL: swap amounts don't reconcile with CSV
- ❌  CSV file missing for a non-empty protocol → CRITICAL
Root gauge note: Curve L2 gauges (rootGauge on Arbitrum/Base) are resolved to their mainnet gauge before checking the CSV — a failed resolution is a data issue, not a false positive.`,
  frax: `Frax bounties report triage (sdFXS distribution — frax is OTC-only):
- ⚠️  "attribution.json not present" → EXPECTED for frax (OTC-only, no aggregator swap), not an error
- ❌  "gauge in claimed_bounties but NOT in CSV" → CRITICAL: bounty claimed on-chain but not distributed
- ❌  "frax.csv missing" when frax has claimed bounties → CRITICAL
- ❌  "sdInTotal mismatch > 0.5%" → CRITICAL: swap amounts don't reconcile with CSV
Only frax is in scope here — curve/fxn are deliberately excluded from the sdFXS gate.`,
  vlCVX: `Distribution timing for vlCVX (Curve+FXN):
- Thursday run = VOTERS distribution (raw-token combined merkle). The Tuesday sCRVUSD delegators merkle for the period does not exist yet — "delegators merkle absent" is EXPECTED then.
- Tuesday run = DELEGATORS distribution (pooled sCRVUSD merkle for Stake DAO delegates' Votium forwarders; everyone else was paid raw on Thursday).
Delegation model (since the 2026-08 on-chain cutover): the delegation artifact spans EVERY on-chain delegate voter — Stake DAO's delegation wallets AND third-party delegates (e.g. Votium/Union). Membership = wallets with CONTRIBUTING WEIGHT in their delegate's applied vote (GaugeVoteHelper replay), NOT raw voting power: a delegator who self-voted, synced late, or re-delegated legitimately drops out. Wallet counts are therefore far larger than pre-cutover single-delegate lists and week-over-week membership can shift with vote behavior — judge against the two delegator gates' output, not against raw-VP intuitions.
If a RUN CONTEXT block names the run, apply its rule directly; only when it is absent infer day-of-week from the "Week:" header date. Apply the rule above before flagging any forwarder-related drift.

Sudden changes in the Tuesday payout (script "vlCVX Delegators Sudden Changes"):
The script lists each wallet whose sCRVUSD payout moved 20% or more against the median wallet since the previous Tuesday (▼ down, ▲ up), followed by the cause it read on chain.
- Every cause except UNEXPLAINED is the holder's own action: an expired lock, a relock, a direct vote, a changed delegate or forwarding. These lines are not issues and do not lower the verdict. On a new vote about a fifth of the wallets move this way (58 and 61 of ~330 on the two December 2026 rounds).
- A line with UNEXPLAINED, or a "not analysed" count, is a warning: give the count in issues.
- When the header says "Same vote as the previous week", weights did not move, so any listed change other than SINGLE_PLATFORM_MIX is a warning.
- When the "Pot:" line moved more than 30%, say so in cross_check_notes and check it against the Reward Flow and Pot Reconciliation outputs.
- Write one cross_check_notes entry with the counts and the leading causes, as in "61 sudden changes (20 down, 41 up): 19 expired locks, 38 more vlCVX, 0 unexplained; 111,810 CVX expired and not relocked". Support answers holders from that line.

CSV mismatch triage for vlCVX:
1. CSV diff≠0 + token NOT in merkle → CRITICAL FAIL: funds computed but never distributed.
2. CSV diff≠0 + token IS in merkle  → WARNING only: known cause — isWrapped=true bounties on Arbitrum/Base votemarket-v2 produce unwrapped tokens that bypass the CSV generator. Funds reached delegators correctly.
When you see a CSV mismatch, check whether the script output mentions the token appearing in merkle claims. If merkle claim count for that token is non-zero, classify as warning not fail.
Base-file triage for vlCVX:
1. If "vlCVX Claims Completeness" shows zero Base claims implicitly (Curve claims match Mainnet-only CSV rows, no 8453 rows) OR the distribution/reward-flow scripts explicitly say "no 8453 entries in CSV" / "Curve Base skipped", then missing Base-specific files are EXPECTED and must not be treated as fail or warning.
2. Only treat missing Base-specific files as fail if there is evidence Base claims should exist (8453 CSV rows, Base claims in claimed_bounties, or script output says Base data required).`,
};

/**
 * Build the LLM prompt from collected script outputs.
 */
function buildPrompt(
  timestamp: number,
  protocol: Protocol,
  scripts: ScriptResult[],
  runType?: RunType
): string {
  const date = new Date(timestamp * 1000).toISOString().split("T")[0];
  const sections = scripts
    .map((s) => `────────── ${s.label} (exit ${s.exitCode}) ──────────\n${s.output}`)
    .join("\n\n");

  const runContext = runType
    ? `
## RUN CONTEXT
This is the ${runType === "delegators" ? "TUESDAY DELEGATORS" : "THURSDAY VOTERS"} run — authoritative, provided by the dispatching pipeline. Apply the ${runType} rules directly; do NOT infer the run day from dates.
`
    : "";

  // When a deterministic gate ran (and passed — failures never reach the
  // models), pin its guarantees so models spend judgment on semantics only.
  const gateContext = scripts.some((s) => s.gate)
    ? `
## DETERMINISTIC GROUND TRUTH
The "vlCVX Deterministic Invariants" script proves — with exact BigInt math against on-chain state at a pinned block — merkle root integrity, per-leaf proof validity, and cumulative preservation (no entitlement shrinks or disappears while unclaimed) for every selected artifact. Voters/delegators delta-exclusivity is proven only when both mainnet targets were selected and the script output shows that cross-target check ran. Lines marked "restatement credits" mean a repo-reviewed, root-pinned restatement ledger (e.g. the Union reassignment) was credited out of the deltas for exactly its own epoch — moved prior-round principal, not a current-week payment; do not flag those amounts. A baseline resolved from a ".superseded.json" artifact and lines marked "justified removal (restatement, claimed==0)" mean a committed restatement is verified but not yet accepted on-chain: the active root's tree is preserved next to the restated one, and each cleared removal is proven unclaimed by an exact-deficit match. Do not flag that pending state.
The "vlCVX delegation artifact" gate proves the delegation artifact agrees with itself: per-delegate pools conserve to the wei, routed group totals match the flattened legs, membership sets agree across chain files.
The "vlCVX RPC delegators" gate proves the artifact against epoch-pinned on-chain state: delegate-set completeness, per-delegate delegator enumeration reconciled exactly with GaugeDelegation's own accounting, contributing weights at the vote, wei-exact pool split, and Votium-registry forwarding groups.
For every gate, exit 0 in this run means only the checks that actually ran are PROVEN. Do NOT re-verify, re-litigate, or emit warnings about them.
Lines marked "🟡 waived" in its output are known, repo-reviewed exceptions (e.g. Round 95 over-claim recovery) — do not flag them as issues.
Spend your judgment on what deterministic math cannot check: whether the INPUTS were correct (repartition vs actual vote outcomes, delegator classification, claims completeness vs claimed bounties), cross-script consistency, and week-over-week anomalies.
`
    : "";

  const basePrompt = `You are a DeFi protocol engineer reviewing automated distribution verification for Stake DAO bounty distributions.

Week: ${timestamp} (${date})  |  Protocol: ${protocol}
${runContext}
## YOUR TASK
Analyze the verification script outputs below. Each script tests a different aspect of the distribution pipeline. You must:
1. Read each script's output and determine if it passed
2. Cross-validate numbers BETWEEN scripts (e.g., delegator counts from parquet vs RPC should be consistent)
3. Flag anything anomalous even if the script itself passed (cross-script inconsistencies, unexpected patterns, missing data)
4. Classify your confidence in the overall result

## BASELINE EXPECTATIONS (typical healthy week — informational, NOT a hard band)
The numbers below describe the typical operating range; they organically drift up over time as the protocol grows. Counts within or slightly above this range are EXPECTED and must NOT be flagged as warnings on size alone.
- vlCVX: ~400–1000 merkle claims, ~30–60 tokens; delegation artifact ~700–1200 wallets across all delegate voters (post 2026-08 per-delegate expansion)
- A delegator count up to ~1.5× the upper bound = organic growth, not anomalous
- Only WARN on size if the count is below the lower bound (potential data loss) or more than ~2× the upper bound (potential duplicate run)
- CSV diff should be exactly 0 for all tokens
- Cumulative merkle: prev + this_week amounts (diff < 1e-9 relative is acceptable BigInt rounding)
- Group split (fwd + nfwd) must be exact (0 diff)
- Share ratio error < 1e-4

## IMPORTANT: TOKEN COUNT CONTEXT
Different scripts count tokens differently — this is normal, NOT a discrepancy:
- "Distribution Verification" counts unique tokens in THIS WEEK's merkle (current claims only)
- "Reward Flow" cumulative merkle counts tokens across ALL weeks (historical + current)
- CSV token count = tokens distributed this week per chain
These counts are expected to differ. Do NOT flag a mismatch between them.

## CROSS-SCRIPT CHECKS
After reading all outputs, verify:
- Delegation artifact wallet counts == on-chain recomputation counts (the RPC delegators script prints both; its exit 0 proves the wei-exact match)
- If Week B detected (same proposalId as prev week): delegator set must be identical to previous week
- If CSV diff ≠ 0: check if Reward Flow mentions the token in merkle claims (present → warning only; absent → fail)

${gateContext}
## SCRIPT OUTPUTS
${sections}

## RESPONSE FORMAT
Respond with ONLY a raw JSON object (no markdown, no text outside JSON):
{
  "verdict": "pass" | "fail" | "warning",
  "confidence": <0.0–1.0>,
  "summary": "<one concise sentence, max 20 words>",
  "issues": ["<issue>", ...],
  "cross_check_notes": ["<any cross-script inconsistency or anomaly>"],
  "chain_status": { "<chain>": "pass" | "fail" | "warning" },
  "script_notes": { "<exact script label>": "<brief metric phrase>" },
  "week_context": "A" | "B" | "unknown"
}

## FIELD RULES

confidence:
- 0.95–1.0: all checks pass and cross-checks consistent (counts within or slightly above baseline counts as healthy)
- 0.7–0.94: minor anomalies (cross-script inconsistency, unexpected pattern) but no failures
- <0.7: uncertain — ambiguous outputs, mixed signals

issues:
- Each issue ONE short sentence, max 15 words
- Name the check and count/scope — no raw hex addresses or large integers
- Bad: "0x0901...e5f6 diff=20349206294183918416061799"
- Good: "Cumulative merkle mismatch for 8 Curve Mainnet tokens"
- Must be empty when verdict is "pass"

cross_check_notes:
- One entry per cross-script observation (even if benign), e.g.:
  "Parquet: 319 delegators, RPC: 319 — consistent"
  "Distribution: 42 this-week tokens; cumulative merkle: 41 historical tokens — expected difference"
- Include at least one note — empty array only if single-script run
- Do NOT flag differences between this-week token counts and cumulative token counts — they measure different things

chain_status:
- One key per chain present in the outputs (e.g. "mainnet", "base")
- Verdict per chain based on that chain's specific results
- Omit chains with no data in the outputs

script_notes:
- Key = EXACT script label from section header (e.g. "vlCVX Distribution Verification")
- Value = short phrase (max 10 words) with the most informative numbers
- MUST include a note for EVERY script — omit only if no output at all
- Extraction guidance per script:
  - "* Distribution Verification" → claim count + token count, e.g. "234 claims, 18 tokens"
  - "* Reward Flow Verification" → CSV balance result + chain count, e.g. "CSV balanced across 3 chains"
  - "* delegation artifact" → delegate + wallet counts, e.g. "4 delegates, 918 wallets: 346 fwd / 572 non-fwd"
  - "* RPC delegators" → recomputation outcome, e.g. "918 wallets wei-exact, forwarding flags match"
  - "* delegation timing" → snapshot block(s), e.g. "block 24741454 (ETH) / 43867680 (Base)"
  - "* Delegators Sudden Changes" → down/up counts + unexplained, e.g. "20 down, 41 up, 0 unexplained"
  - "Bounties Report Verification" → gauge/CSV counts or failure, e.g. "42 gauges, 3 CSVs"

week_context:
- "A" if new proposalId (different from previous week)
- "B" if same proposalId as previous week (delegator set must be identical)
- "unknown" if cannot determine from script output

## VERDICT RULES
- "pass" (confidence ≥ 0.9): all ✅, zero ❌, cross-checks consistent
- "fail" (any confidence): missing required files, invalid merkle root, delegation address in merkle, BigInt group-split mismatch, delegation artifact vs on-chain recomputation mismatch (wallet set, wei amounts, or forwarding groups), CSV diff≠0 AND token NOT in merkle
- "warning": non-critical only — optional file absent, week-over-week >20% change (on the Tuesday delegators payout, only a change the "Sudden Changes" script marks UNEXPLAINED), CSV diff≠0 BUT token IS in merkle, cross-script count discrepancy <5%, ⚠️ RPC warnings where counts still match`;

  const context = PROTOCOL_CONTEXT[protocol as keyof typeof PROTOCOL_CONTEXT];
  if (context) return `${basePrompt}\n\n${context}`;
  return basePrompt;
}

/**
 * Ask a specific LLM client to analyze pre-collected script outputs.
 * Separating this from runScripts() lets compareModels.ts query N models
 * against the same outputs without re-running the scripts.
 */
export async function analyze(
  client: LLMClient,
  timestamp: number,
  protocol: Protocol,
  scripts: ScriptResult[],
  runType?: RunType
): Promise<VerificationResult> {
  const fallback = {
    verdict: "fail" as Verdict,
    summary: "LLM analysis unavailable",
    issues: [],
  };

  const prompt = buildPrompt(timestamp, protocol, scripts, runType);
  const { result: parsed, error } = await client.analyzeJson<{
    verdict: Verdict;
    summary: string;
    issues: string[];
    script_notes?: Record<string, string>;
    confidence?: number;
    cross_check_notes?: string[];
    chain_status?: Record<string, Verdict>;
    week_context?: "A" | "B" | "unknown";
  }>(prompt, fallback, {
    maxTokens: client.model.startsWith("minimax-") ? 16_384 : 4096,
    timeout: 180_000,
  });

  if (error) throw new Error(`[${client.model}] ${error}`);
  if (!["pass", "warning", "fail"].includes(parsed.verdict)) {
    throw new Error(`[${client.model}] Invalid verdict: ${parsed.verdict}`);
  }

  if (typeof parsed.summary !== "string" || !Array.isArray(parsed.issues) ||
      !parsed.issues.every((issue) => typeof issue === "string")) {
    throw new Error(`[${client.model}] Invalid summary or issues`);
  }

  return {
    verdict: parsed.verdict,
    summary: parsed.summary,
    issues: parsed.issues ?? [],
    scripts,
    scriptNotes: parsed.script_notes,
    confidence: parsed.confidence,
    crossCheckNotes: parsed.cross_check_notes,
    chainStatus: parsed.chain_status,
    weekContext: parsed.week_context,
  };
}

/**
 * Convenience: run scripts then analyze — the common single-model path.
 */
export async function verify(
  client: LLMClient,
  timestamp: number,
  protocol: Protocol = "all",
  invariantTarget: InvariantTarget = "both"
): Promise<VerificationResult> {
  const date = new Date(timestamp * 1000).toISOString().split("T")[0];

  console.log(`\n[verify] week ${timestamp} (${date}), protocol=${protocol}, model=${client.model}`);

  const scripts = runScripts(timestamp, protocol, invariantTarget);
  console.log(`  → analyzing with ${client.model} (${client.provider})`);
  return analyze(client, timestamp, protocol, scripts);
}

// ── Multi-model consensus ────────────────────────────────────────────────────

const VERDICT_RANK: Record<Verdict, number> = { pass: 0, warning: 1, fail: 2 };

function avgConfidence(models: ModelVerdict[], verdict: Verdict): number {
  const matching = models.filter((m) => m.verdict === verdict && m.confidence != null);
  if (matching.length === 0) return 0.5;
  return matching.reduce((sum, m) => sum + m.confidence!, 0) / matching.length;
}

function resolveConsensus(
  modelVerdicts: ModelVerdict[],
  allScriptsPass: boolean
): { verdict: Verdict; method: ConsensusResult["consensusMethod"] } {
  const responded = modelVerdicts.filter((m) => m.verdict !== null);

  const counts: Record<Verdict, number> = { pass: 0, warning: 0, fail: 0 };
  for (const m of responded) counts[m.verdict!]++;

  const unanimous = responded.every((m) => m.verdict === responded[0].verdict);
  if (unanimous) {
    let verdict = responded[0].verdict!;
    if (verdict === "fail" && allScriptsPass) verdict = "warning";
    return { verdict, method: "unanimous" };
  }

  const maxCount = Math.max(counts.pass, counts.warning, counts.fail);
  const tied = (["fail", "warning", "pass"] as Verdict[]).filter((v) => counts[v] === maxCount);

  let majority: Verdict;
  if (tied.length === 1) {
    majority = tied[0];
  } else {
    majority = tied.reduce((best, v) => {
      const confBest = avgConfidence(responded, best);
      const confV = avgConfidence(responded, v);
      if (confV > confBest) return v;
      if (confV === confBest && VERDICT_RANK[v] > VERDICT_RANK[best]) return v;
      return best;
    });
  }

  if (majority === "fail" && allScriptsPass) majority = "warning";
  return { verdict: majority, method: "majority" };
}

/**
 * Run scripts once, query multiple models in parallel, resolve by consensus.
 */
export async function verifyWithConsensus(
  clients: LLMClient[],
  timestamp: number,
  protocol: Protocol = "all",
  invariantTarget: InvariantTarget = "both",
  runType?: RunType
): Promise<ConsensusResult> {
  const date = new Date(timestamp * 1000).toISOString().split("T")[0];
  const modelNames = clients.map((c) => c.model).join(", ");

  console.log(`\n[verify] week ${timestamp} (${date}), protocol=${protocol}${runType ? `, run=${runType}` : ""}`);
  console.log(`  models: ${modelNames}`);

  const scripts = runScripts(timestamp, protocol, invariantTarget);
  const allScriptsPass = scripts.every((s) => s.exitCode === 0);

  console.log(`  scripts: ${scripts.map((s) => `${s.label}(${s.exitCode})`).join(", ")}`);

  // Deterministic gates are the hard floor: when one fails there is nothing
  // for a model to weigh — fail immediately and skip the LLM round entirely.
  const failedGates = scripts.filter((s) => s.gate && s.exitCode !== 0);
  if (failedGates.length > 0) {
    const labels = failedGates.map((g) => g.label).join(", ");
    console.log(`  ❌ deterministic gate failed (${labels}) — models not queried`);
    for (const gate of failedGates) {
      const diagnostic = sanitizeGateDiagnostic(gate.output) || "(no output captured)";
      console.error(
        `\n  ── ${gate.label} output ──\n${diagnostic}\n  ── end ${gate.label} output ──`
      );
    }
    return {
      verdict: "fail",
      summary: `Deterministic gate failed: ${labels}`,
      issues: failedGates.map(
        (g) => `${g.label} exited ${g.exitCode} — see script output for violations`
      ),
      scripts,
      modelVerdicts: [],
      consensusMethod: "script-only",
    };
  }

  console.log(`  → querying ${clients.length} models in parallel…`);

  const modelVerdicts: ModelVerdict[] = await Promise.all(
    clients.map(async (client): Promise<ModelVerdict> => {
      const t0 = Date.now();
      try {
        const result = await analyze(client, timestamp, protocol, scripts, runType);
        return {
          model: client.model,
          verdict: result.verdict,
          summary: result.summary,
          issues: result.issues,
          scriptNotes: result.scriptNotes,
          confidence: result.confidence,
          crossCheckNotes: result.crossCheckNotes,
          chainStatus: result.chainStatus,
          weekContext: result.weekContext,
          ms: Date.now() - t0,
        };
      } catch (err) {
        return {
          model: client.model,
          verdict: null,
          error: String(err),
          ms: Date.now() - t0,
        };
      }
    })
  );

  const missing = modelVerdicts.filter((m) => m.verdict === null);
  if (modelVerdicts.length === 0 || missing.length > 0) {
    return {
      verdict: "fail",
      summary: `${modelVerdicts.length - missing.length}/${clients.length} models responded — all configured models are required`,
      issues: missing.map((m) => `[${m.model}] ${m.error ?? "No verdict"}`),
      scripts,
      modelVerdicts,
      consensusMethod: "insufficient-models",
    };
  }

  const { verdict, method } = resolveConsensus(modelVerdicts, allScriptsPass);

  const responded = modelVerdicts.filter((m) => m.verdict !== null);
  const matching = responded.filter((m) => m.verdict === verdict);
  const best = matching.length > 0
    ? matching.reduce((a, b) => (b.confidence ?? 0) > (a.confidence ?? 0) ? b : a)
    : responded[0];

  return {
    verdict,
    summary: best?.summary ?? "",
    issues: best?.issues ?? (allScriptsPass ? [] : ["See raw script output for details"]),
    scripts,
    scriptNotes: best?.scriptNotes,
    confidence: best?.confidence,
    crossCheckNotes: best?.crossCheckNotes,
    chainStatus: best?.chainStatus,
    weekContext: best?.weekContext,
    modelVerdicts,
    consensusMethod: method,
  };
}
