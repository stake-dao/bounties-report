# sdToken report gate

Run before publishing reports and again before freezing the distribution:

```sh
pnpm tsx script/sdTkns/verify/reportGate.ts --period 1789603200
```

Use `--protocol curve` or `--protocol fxn` to inspect one protocol. FXN report publication also requires its verified `--completion <file>` proof. `--notify-only` sends the results to Telegram without blocking; the normal command exits nonzero on a failed check.

| Check | Blocking condition |
| --- | --- |
| R1 Source completeness | Current claim files differ from on-chain VoteMarket v1/v2 claim events, including duplicates, amounts, chains, gauges and canonical tokens. RPC errors fail the check. |
| R2 Claim amounts | Report quantities do not reconcile with claims across sd/raw/delegation lanes, or a claim is silently dropped. OTC rows reconcile instead with the week's `OTCWithdrawn` registry releases; a release without a row fails, unless a completion proof gates the weekly report before the OTC report exists. Curve additionally verifies that reported quantities were funded and consumed in the attributed atomic conversions; a Guard week relies on its completion proof instead, once published only while the report files it hashed are unchanged. FXN's separate funding/swap/conversion flow is validated by its completion proof before publication. |
| R3 Proceeds conservation | CSV totals or attribution differ from actual sdToken receipts beyond six-decimal CSV rounding and bounded JSON float dust. Each attributed conversion/cleanup must match an actual receipt. OTC rows must add up to the sd their release transactions delivered to Botmarket; those receipts are the OTC lane's, set aside from a completion proof's own deliveries. |
| R4 Allocation weights | Conversion proceeds, per-token budgets, gauge allocations or printed percentages disagree. WETH conversions must follow their input weights. With an FXN completion proof, token budgets must follow confirmed swap proceeds and native funding. Gauge allocations follow each token's raw claim weights. OTC rows follow the OTC report's rule: released sd 1:1, released native at the swap's conversion rate, released WETH sharing the rest by amount. |
| R5 WETH ledger | Declared WETH totals differ from the transaction ledger, or the signed residual is worth at least $50. Cleanup settlement uses actual WETH transfers, not legacy native-token basis labels. |

Historical volume is compared separately per chain/token against its four-week median. Changes outside ±50% are advisories (grouped per protocol/source/chain in the notification) and missing history is a warning; neither is a completeness failure. Source completeness is established by events rather than volume heuristics.

Allocation checks use actual converted proceeds. A favorable conversion therefore increases the budget rather than failing a comparison with a later pool quote. No current pool-rate tolerance or volume acknowledgment is needed.

Curve input verification assumes the atomic conversion lane; Guard weeks of either protocol are verified by their completion proof. Unwrapped rewards on other chains are outside the Ethereum sd report and are listed explicitly as warnings. This gate does not validate their separate distributions.

The FXN weekly Actions job needs `GIT_ACCESS_TOKEN` with Contents read and Actions read access to the private `stake-dao/automation-guard` repository, plus the Guard Redis connection and an ACL that permits its FXN reconciliation lease and journal checks. A manual Guard check does not trigger the Maestro report step: dispatch `reports.yaml` with `protocol=fxn`, `type=weekly` and its successful `check_run_id`. Completion failures are recorded in both the job log and `job-result` artifact.

## Prepare both trees before freezing claims

`sdtokens-post-freeze.yaml` keeps the existing `check` and `post-freeze` stages. The coordinated Watchdog rollout uses `stage=atomic` instead. It does not freeze claims or move funds.

1. Run the report gate, rebuild both sdCRV and sdFXN trees and independently reconstruct them. V7 requires the two live roots to match the carry-over trees. A frozen, stale or already applied parent stops preparation.
2. Record `verified=true`, `postFreeze=false` and each token's exact funding ceiling. `verified` describes producer checks only. Snapshot the distribution and claims before committing; compare them with the final pushed revision, including after a rebase.
3. In execute mode, publish `job-result/job_result.json` with the final `commitHash` and `period`. Maestro sends this run ID to both Watchdog checks. Guard needs two independent approvals before it can freeze, fund and queue the pair in one transaction.

If a claim changes the carry-over before submission, reconcile any transaction first, then rebuild the pair. Do not reuse a previous approval. Publishing to `latest/` still requires matching active roots after the timelock.
