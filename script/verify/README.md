# Verification Pipeline

This directory contains automated verification for weekly distributions and bounty reports. Verification scripts produce deterministic local checks; `aiVerify.ts` can then send those outputs to the configured LLM provider for triage and Telegram reporting.

## Files

| File | Role |
|---|---|
| `verificationScripts.ts` | Script registry, argument builder, and safe gate diagnostics |
| `distributionVerify.ts` | Subprocess runner, LLM prompt builder, and consensus helpers |
| `aiVerify.ts` | Main CLI for consensus verification and Telegram reporting |
| `compareModels.ts` | Runs scripts once and compares multiple model verdicts |
| `verifyBountiesReport.ts` | Verifies report CSVs, attribution files, claimed bounties, and BotMarket allowlist |
| `telegramReport.ts` | Formats and sends Telegram reports |
| `../utils/llmClient.ts` | Provider-agnostic LLM interface |
| `../utils/openCodeZen.ts` | Opencode ZEN-backed client |

## Supported Protocols

`distributionVerify.ts` currently accepts:

```typescript
export type Protocol = "vlCVX" | "bounties" | "spectra" | "frax" | "all";
```

Registered scripts:

- vlCVX distribution, reward flow, claims completeness, delegation artifact coherence, and on-chain delegator recomputation.
- vlCVX Tuesday sudden changes (`script/vlCVX/verify/delegatorsMovers.ts`, not a gate): wallets whose payout moved 20% or more against the median wallet, each with its on-chain cause. The models analyse it and warn on a change with no cause.
- bounty report verification through `verifyBountiesReport.ts`.
- sdSPECTRA distribution verification through `verifySpectraDistribution.ts`.
- frax-only bounty verification (the sdFXS gate) — `verifyBountiesReport.ts --only frax`.

## Usage

```bash
# Consensus verification for the current week
pnpm tsx script/verify/aiVerify.ts

# Specific week/protocol
pnpm tsx script/verify/aiVerify.ts --timestamp 1771459200 --protocol vlCVX
pnpm tsx script/verify/aiVerify.ts --timestamp 1771459200 --protocol vlCVX --target voters
pnpm tsx script/verify/aiVerify.ts --timestamp 1771459200 --protocol bounties
pnpm tsx script/verify/aiVerify.ts --timestamp 1771459200 --protocol spectra
pnpm tsx script/verify/aiVerify.ts --timestamp 1771459200 --protocol frax

# Override models (defaults: claude-opus-4-7, gpt-5.5, minimax-m2.7)
pnpm tsx script/verify/aiVerify.ts --model claude-opus-4-7
pnpm tsx script/verify/aiVerify.ts --models claude-opus-4-7,gpt-5.5,minimax-m2.7

# Model comparison without consensus reporting
pnpm tsx script/verify/compareModels.ts --timestamp 1771459200 --protocol vlCVX
```

Required for LLM triage:

```text
OPENCODE_ZEN_API_KEY
```

Optional Telegram variables:

```text
TEST_TELEGRAM_API_KEY
TEST_TELEGRAM_CHAT_ID
```

The underlying verification scripts can also be run directly and do not require an LLM key.

The vlCVX invariant target defaults to `both`, which includes voters/delegators
delta-exclusivity. Target-specific generation jobs can use `--target voters` or
`--target delegators` when only that artifact exists.

Cross-merkle exclusivity runs at two granularities: per (account, token)
(`EXCL_DELTA_OVERLAP`) and per account (`EXCL_ADDR_DELTA_OVERLAP`). The
address-level pass exists because the realistic double-pay never collides on a
token (Tuesday pays sCRVUSD, Thursday pays raw tokens); it auto-clears the
legitimate platform split (pooled forwarder on one gauge platform, direct
voter/raw route on the other) from the week's own artifacts — the per-platform
`sources` in `delegators_split_breakdown.json` vs the address-keyed
`repartition.json` and raw-routed delegation legs — and fails closed on
anything it cannot attribute. Waivers for address-level violations use the
`"*"` token wildcard.

## Verdicts

| Verdict | Meaning |
|---|---|
| `pass` | Required scripts passed and no material issue was found |
| `warning` | Known non-critical issue or expected missing optional data |
| `fail` | Missing required files, invalid merkle/root data, undistributed funds, or failed critical consistency checks |

`aiVerify.ts` exits `1` if any selected protocol returns `fail`; otherwise it exits `0`.

## Adding a Verification Script

1. Create a script that prints useful human-readable output and exits non-zero on failure.
2. Add it to the `SCRIPTS` registry in `distributionVerify.ts`.
3. Include the applicable protocol list.
4. Add protocol-specific triage notes to `PROTOCOL_CONTEXT` only when generic verdict rules are insufficient.

Example registry entry:

```typescript
{
  label: "vlSDT Distribution Verification",
  path: "script/vlSDT/verify/distribution.ts",
  args: (ts) => ["--timestamp", String(ts)],
  protocols: ["vlSDT", "all"],
}
```

If a new protocol is added, also extend the `Protocol` union type and any workflow or Telegram formatting that should expose it.
