# sdToken Distribution System

The sdToken pipeline converts weekly voting incentives into merkle trees for Stake DAO liquid locker voters and delegators.

## Scope

Operational reports currently cover:

| Report | Space | Token / output | Network |
|---|---|---|---|
| `curve.csv` | `sdcrv.eth` | sdCRV | Ethereum |
| `balancer.csv` | `sdbal.eth` | sdBAL | Ethereum |
| `frax.csv` | `sdfxs.eth` | legacy sdFXS and universal Fraxtal sdFXS | Ethereum / Fraxtal |
| `fxn.csv` | `sdfxn.eth` | sdFXN | Ethereum |
| `cake.csv` | `sdcake.eth` | sdCAKE | BSC |
| `spectra.csv` | `sdspectra.eth` | universal Base sdSpectra | Base |

Raw token rows can be added under `bounties-reports/{timestamp}/raw/{protocol}/`; see [Raw Token Distributions](../../README-raw-tokens.md).

## Key Files

- `generateMerkle.ts` - legacy sdToken merkle generator. It reads protocol CSVs, applies Snapshot vote weights and delegation rules, carries unclaimed balances, writes `merkle.json`, `delegationsAPRs.json`, and `log.json`, and prepares root update calldata.
- `generateUniversalMerkleFrax.ts` - cumulative Fraxtal sdFXS merkle generator. Requires reviewed historical inputs, preserves the active baseline and reserve, and writes only the dated tree and evidence. It never writes `latest`.
- `generateUniversalMerkleSpectra.ts` - cumulative Base sdSpectra merkle generator. Reads Spectra repartition output and writes `bounties-reports/{timestamp}/sdTkns/sdtkns_merkle_8453.json` plus `bounties-reports/{timestamp}/spectra/merkle_data.json`.
- `claims/` - claim fetchers for Votemarket, Votemarket v2, and Spectra.

Shared merkle logic lives in `script/utils/merkle/` and `script/shared/merkle/`.

## Attribution des votes automatiques sdCRV

Seuls les portefeuilles délégués au bot à la création de la proposition sont éligibles. Leurs préférences sont lues au dernier bloc Ethereum antérieur ou égal à l’horodatage du bulletin accepté du bot. Comme le bot, le calcul divise par la somme de **tous** les poids enregistrés : si 50 % vont à une gauge absente du scrutin, seuls les 50 % restants contribuent. Un portefeuille qui a aussi voté en direct est payé uniquement selon son bulletin direct ; un bulletin direct à zéro VP exclut également la voie automatique.

Le générateur compare les contributions au bulletin signé **gauge par gauge**. La marge numérique dépend du VP et du nombre de termes additionnés sur la gauge ; elle ne s’applique jamais aux montants de récompenses en wei. Plusieurs combinaisons de votants directs peuvent expliquer le bulletin si elles mènent exactement aux mêmes bénéficiaires automatiques. Si aucun résultat ne correspond, que les bénéficiaires sont ambigus, ou que la recherche dépasse son budget, aucun arbre ne doit être publié. Le VP est recalculé avec les stratégies enregistrées sur la proposition.

Le bulletin ne contient ni la liste des contributeurs ni le bloc de lecture de chaque préférence. On ne peut donc pas détecter une permutation de préférences pendant la préparation du vote qui laisse tous les totaux par gauge inchangés. Le recalcul automatique couvre les scrutins créés à partir du 21 mai 2025, si les archives nécessaires sont disponibles.

## Weekly Flow

1. Fetch claimed rewards into `weekly-bounties/{timestamp}/...`.
2. Generate report CSVs in `bounties-reports/{timestamp}/`.
3. Run the relevant merkle generator.
4. Verify reports and outputs.
5. Publish current files into `bounties-reports/latest/`.

## Commands

```bash
# Legacy sdToken merkle
pnpm sd-merkle

# Universal sdFXS merkle (review and fund these manifests first)
pnpm sd-merkle:frax --input path/to/period.json

# Spectra report, repartition, and universal sdSpectra merkle
pnpm spectra-report
pnpm spectra-repartition
pnpm sd-merkle:spectra

# Report generation examples
make -f automation/reports.mk run-weekly-curve
make -f automation/reports.mk run-weekly-fxn
```

Most scripts accept the current Thursday 00:00 UTC epoch by default. sdFXS has no date default; sdSpectra accepts `--timestamp`:

```bash
pnpm tsx script/sdTkns/generateUniversalMerkleSpectra.ts --timestamp 1771459200
```

### sdFXS catches up original periods separately

The [catch-up ledger](../../docs/sdfxs-catchup/README.md) distinguishes historical claim opportunities from received funds. Do not feed its FXS estimates to a tree as sdFXS rewards.

Each JSON manifest supplies `period`, `proposalId`, `snapshotBlock` (Ethereum), `delegationBlock` (Ethereum at proposal creation), `fraxtalSnapshotBlock`, `ethereumFromBlock`, `ethereumToBlock`, `fraxtalFromBlock`, `fraxtalToBlock`, `reserveBlock`, `baselineRoot`, and `rewards: [{ "gauge": "0x…", "amountWei": "…" }]`. Blocks and periods are positive integers; reward amounts are positive integer **sdFXS wei strings** assigned to gauges from reconciled conversion receipts. The Ethereum receipt range records provenance for review; it does not automatically price or convert FXS to sdFXS. The legacy USD CSV report remains diagnostic and is not an allocation input.

Pass repeated `--input` arguments for multiple weeks. Their baseline root, reserve block and final funding block must match. The generator processes each original proposal independently, subtracts direct voters from delegation, checks the delegation cache against registry history, and merges the active cumulative tree only once. It refuses historical auto-voter ballots until a pinned reconstruction is implemented. Each funding range starts **after** the protected reserve block; overlapping incoming transfers are counted once across the batch. Missing archives, uncovered delegations, a decreased entitlement, or insufficient funding abort before writing. Integer division dust stays undistributed and is recorded.

The dated output uses the last input period and cannot overwrite an existing file. It records inputs, funding, transfer identities and block hashes in `sdtkns_merkle_252.evidence.json`. It does not refresh APRs or generate root-setting calldata. The workflow requires `period` and `sdfxs_input` for a single-period generation; multi-period batches use the CLI. Publishing requires `period` and verifies every leaf and proof against the **active**, accepted Fraxtal root. Root activation and publication require separate approval; generation never performs either. Refresh the state pins and rerun the funding checks before requesting a production root update.

## Outputs

Legacy sdToken generator:

- `bounties-reports/{timestamp}/merkle.json`
- `bounties-reports/{timestamp}/delegationsAPRs.json`
- root-level `log.json`

Universal generators:

- `bounties-reports/{timestamp}/sdTkns/sdtkns_merkle_252.json` for sdFXS on Fraxtal.
- `bounties-reports/{timestamp}/sdTkns/sdtkns_merkle_8453.json` for sdSpectra on Base.

Published copies are documented in [bounties-reports/latest/README.md](../../bounties-reports/latest/README.md).

## Delegation

The generator handles:

- Stake DAO delegation address: `0x52ea58f4FC3CEd48fa18E909226c1f8A0EF887DC`
- Auto-voter delegation address: `0x0657C6bEe67Bb96fae96733D083DAADE0cb5a179`
- direct-voter exclusions so users who vote directly are not also counted through delegation.

## Verification

```bash
pnpm tsx script/repartition/sdTkns/reportVerifier.ts curve
pnpm test:integration
```
