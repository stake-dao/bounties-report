# vlCVX Rewards Distribution

The vlCVX pipeline distributes Convex voting rewards to direct voters, Stake DAO delegators, and Votium forwarders.

## Process

1. Fetch claims.
   - Votemarket v2 claims use `claims/generateConvexVotemarketV2.ts`.
   - Votium forwarded rewards use `claims/generateConvexVotium.ts`.
2. Generate reports with `1_report.ts`.
   - Outputs `bounties-reports/{timestamp}/cvx.csv` and, when applicable, `cvx_fxn.csv`.
3. Generate repartition data with `2_repartition/index.ts`.
   - Writes Curve/FXN repartitions under `bounties-reports/{timestamp}/vlCVX/curve/` and `.../vlCVX/fxn/`.
   - Writes delegation repartitions for forwarders and non-forwarders.
4. Generate voter merkles with `3_merkles/createCombinedMerkle.ts`.
   - Outputs `vlcvx_merkle.json` and chain-specific `vlcvx_merkle_{chainId}.json`.
5. Generate forwarded-delegator merkle with `3_merkles/createDelegatorsMerkle.ts`.
   - Outputs `merkle_data_delegators.json`.
6. Verify on-chain roots and publish current files to `bounties-reports/latest/vlCVX/`.

On-chain swaps, root submission, and final publish are handled outside these scripts by automation jobs and the `vlCVX: Distribution` workflow.

## Payment routing: Tuesday pool vs Thursday raw

Only wallets that forward to Stake DAO's Votium forwarder AND delegate to a
Stake DAO delegate (`VLCVX_POOLED_DELEGATES`) AND did not vote themselves on
that platform settle through the pooled Tuesday sCRVUSD merkle. Every other
leg — own votes (including by Stake DAO delegators), and slices of other
delegates' votes (for example, The Union's) — is paid raw tokens in the
Thursday combined merkle. Routing is per platform: a wallet can be pooled on
FXN and raw on Curve.

In `repartition_delegation.json`, the `perDelegate` sections keep registry
facts (who forwards), while `totalPerGroup` carries the payment routes:
`forwarders` = pooled Tuesday, `nonForwarders` = raw Thursday (including the
forwarders behind non-Stake-DAO delegates). The ops swap sizes the Tuesday
pot from `totalPerGroup.forwarders`.

**Tuesday proceeds.** For each VoteMarket token, match the quantity sold to the
pooled entitlement across Curve and FXN. Each sale must have its own matching
crvUSD transfer, sCRVUSD mint and vault deposit. crvUSD rewards need no sale: the
amount leaving the vault must be deposited in full, and counts as sold. Sum each
wallet’s units earned × shares minted ÷ units sold across tokens without rounding.
Split the adjusted pot once by these weights, breaking equal remainders by
lowercase address.
Watchdog rebuilds the amounts from chain evidence without our breakdown.

A token without a sale is left out of the split when the executor never sold it
for crvUSD, or when its amount is worth less than 20 crvUSD at our last sale
price. It stays in the reward vault, and the breakdown lists it under `unsold`.
Any other missing sale stops generation. Watchdog applies the same rule, so
change both together.

The separate market check still requests Tuesday 07:45 UTC DefiLlama history
(04:00–08:00 UTC observations), checks stablecoin pegs and compares GeckoTerminal.
It can stop generation. A revised quote cannot move money between wallets.

## Votium forwarders money flow

Votium claims all users registered behind Stake DAO's forwarder through one
aggregate leaf, landing on the rewards recipient (`VOTIUM_FORWARDER`).
`claims/generateConvexVotium.ts` reconstructs the per-address attribution for
every INDIVIDUALLY routed leg (pooled legs never appear in it) and writes:

- `claimed_bounties_convex.json` — the tokens actually claimed;
- `forwarders_voted_rewards.json` — each user's `{ amountWei, usd }`
  attribution, already reconciled against the claimed amounts;
- `votium_verification.json` — the claim scan blocks, price quotes, complete
  selected Curve and FXN Llama rounds, proposal metadata, active delegator
  lists and resolved token metadata used to reproduce that attribution.
  The evidence is written first, in the same period's `votium/` directory.
  The producer queries DefiLlama's historical series at 09:45 UTC on the Wednesday
  before the distribution. It accepts observations from 06:00 through 10:00 UTC
  that day. Delayed runs use the same reference. It saves the timestamp and price of each
  returned observation. Missing or invalid quotes stop generation; live prices
  cannot substitute for them. Past periods are not backfilled.

`3_merkles/createCombinedMerkle.ts` pays those legs as RAW TOKEN leaves in
the Thursday voters merkle (curve/mainnet pass, claim weeks only) via
`utils/votiumRawPayouts.ts`, and stages the matching ops instruction
`bounties-reports/<period>/vlCVX/votium_thursday_withdrawal.json`: the
Thursday batch must carry a dedicated votium-vault → voters-distributor
withdraw of exactly these amounts, and the votium swap job sweeps only the
remainder into sCRVUSD for the Tuesday pot.

The payout path is deliberately strict:

- the attribution file is ignored when absent and rejected when its matching
  claimed-bounties file is absent — and the merkle step refuses to run when
  bounties were claimed but the attribution file is missing, so a crashed
  generation cannot silently fold forwarder value into the delegators pool;
- reward symbols must resolve to canonical Ethereum token addresses;
- only entries with a positive claimed `amountWei` are payable, and allocated
  token totals cannot exceed the claimed totals (re-validated at merkle time);
- the $1 wallet minimum uses the sum of per-token realized USD values **after
  the claim cap**, each floored to USD micros from the attribution file;
  below-minimum value stays with the pool and settles through the Tuesday pot;
- the withdrawal instruction is written only after every merkle output
  landed, so a half-finished run cannot describe unpublished leaves.

`createDelegatorsMerkle.ts` splits the Tuesday pot by the pooled wallets'
realized VoteMarket proceeds (`delegators_split_breakdown.json` records sales,
the common weight denominator and each platform’s contribution;
`verify/verifyForwardersMerkle.ts` re-checks the pot total
and the exact per-address deltas from it, and fails the pipeline when they
disagree).

## Votium proceeds over two weeks (ENG-2105)

A Votium round is now swapped once, in the week its round ends, so what
delegators earn no longer depends on where the market goes over the following
fortnight. The payout is still spread over two Tuesdays — by the merkle rather
than by the swap:

- the merkle that follows the swap distributes **half** of the
  Votium-attributable sCRVUSD and writes the rest to
  `votium_scrvusd_carryover.json`;
- the next distribution adds that carried half to its own pot and records the
  period it consumed in `delegators_split_breakdown.json` →
  `votium.carriedInFrom`, which is what stops a half from ever being paid
  twice. A skipped Tuesday delays the second half by a week (look-back window:
  4 weeks) instead of stranding it.

Votium batches must withdraw the vault’s reward tokens to the executor and
use the Votium sale lane. They change the pot only. Mixed batches, orphan
deposits and unknown sources stop generation until reconciled.

In the week a round is sold, the Votium claimed beyond the Thursday reserve must
be sold before the list is built. Generation stops while a token we sell is left
for 20 crvUSD or more at our last sale price. Smaller leftovers and tokens the
executor never sold are listed under `votium.unsold`. The independent check
applies the same rule from chain evidence, so change both together.

**Registered credits.** A list can add fixed sCRVUSD amounts on top of its pot.
The amounts per wallet live in `credits/`, pinned by root and period in
`script/verify/invariants/restatements.vlcvx.json`. The breakdown records them as
`credits`, and `availableForDistribution` stays the weekly pot. The independent
check holds its own copy for the same period and refuses anything else. Never
move an entry to another period once its list is active: it would apply twice.

Everything comes from chain state plus committed artifacts, so a
`FORCE_MERKLE` re-run reproduces the same numbers, and a carryover is
re-derived from the chain before it is spent.

The split stays dormant until `VOTIUM_MERKLE_SPLIT_FROM_PERIOD`
(`script/utils/constants.ts`, overridable with the `VOTIUM_MERKLE_SPLIT_FROM`
env var) is set to the period of the first round swapped in one window — that
is what makes this side and the swap job start on the same round.

## Commands

```bash
# Report and repartition
make -f automation/reports.mk run-weekly-vlcvx
make -f automation/distribution.mk validate-reports PROTOCOL=vlCVX
make -f automation/distribution.mk run-repartition PROTOCOL=vlCVX

# Voter merkle
make -f automation/distribution.mk run-merkles PROTOCOL=vlCVX TYPE=non-delegators

# Forwarded-delegator merkle
make -f automation/distribution.mk run-merkles PROTOCOL=vlCVX TYPE=delegators

# User diagnostics
pnpm vlcvx-diagnose
```

Set `FORCE_UPDATE=true` when a script refuses to overwrite existing period files.

## Outputs

Weekly files:

- `bounties-reports/{timestamp}/vlCVX/curve/repartition*.json`
- `bounties-reports/{timestamp}/vlCVX/fxn/repartition*.json`
- `bounties-reports/{timestamp}/vlCVX/vlcvx_merkle.json`
- `bounties-reports/{timestamp}/vlCVX/vlcvx_merkle_{chainId}.json`
- `bounties-reports/{timestamp}/vlCVX/merkle_data_delegators.json`
- `bounties-reports/{timestamp}/vlCVX/APRs.json`

Published files:

- `bounties-reports/latest/vlCVX/vlcvx_merkle.json`
- `bounties-reports/latest/vlCVX/vlcvx_merkle_{chainId}.json`
- `bounties-reports/latest/vlCVX/vlcvx_merkle_delegators.json`
- `bounties-reports/latest/vlCVX/APRs.json`

## Verification

```bash
pnpm tsx script/verify/aiVerify.ts --protocol vlCVX
pnpm tsx script/vlCVX/verify/distribution.ts --timestamp 1771459200
pnpm tsx script/vlCVX/verify/rewardFlow.ts --timestamp 1771459200
pnpm tsx script/vlCVX/verify/verifyDelegators.ts --timestamp 1771459200 --gauge-type all
pnpm tsx script/vlCVX/verify/delegators-rpc.ts --timestamp 1771459200 --gauge-type all
```
