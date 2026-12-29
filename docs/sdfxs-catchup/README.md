# sdFXS catch-up ledger

**October–December compensation needs new funding and approval.** The accepted Fraxtal tree still recomputes to the 8 October distribution. Almost all its apparent surplus belongs to earlier voter rewards. VoteMarket v1 cannot replay closed weeks: historical claim opportunities are not additive debts or available sdFXS.

This ledger supports [ENG-2349](https://linear.app/stake-dao/issue/ENG-2349/restore-sdfxs-reward-distribution-and-reconcile-fraxtal-harvesting). [ledger.json](ledger.json) contains exact integer amounts, block hashes, every original October–December ballot and choice, complete registry-verified delegator sets, campaign inventory, custody reads and transfer logs. [reconciliation.json](reconciliation.json) contains lifetime balance reconciliation, older liabilities and the sequential compensation estimate with pinned inputs. No transactions, funding overrides, production manifests, root updates or publications were made.

## Nine periods remain undistributed

All rows concern Ethereum VoteMarket v1 `0x000000060e56DEfD94110C1a9497579AD7F5b254`, campaign **67**, gauge `0x4c9AD8c53d0a001E7fF08a3E5E26dE6795bEA5ac`, and FXS `0x3432B6A60D23Ca0dFCa7761B7ab56459D9C964D0` (18 decimals). The claimant is locker `0xCd3a267DE09196C48bbB1d9e842D7D7645cE448f`.

`claimable` is the exact view result. `claim()` is the exact net result of an **eth_call from the locker**, without balance/storage overrides; it accounts for the contract's different fee rounding. This does not prove a production keeper has authority to execute it. The two amounts are alternatives, not separate rewards.

| Week / epoch | Original proposal | Ethereum observation block | `claimable` FXS wei | Simulated `claim()` FXS wei | Status at final pin |
|---|---|---:|---:|---:|---|
| 15 Oct / 1792022400 | P1 | 26244424 | 68227735580942606601 | 68227735580942606602 | Closed; not replayable |
| 22 Oct / 1792627200 | P1 | 26294679 | 101245710156296781178 | 101245710156296781179 | Closed; not replayable |
| 29 Oct / 1793232000 | P2 | 26344898 | 200974469287110747299 | 200974469287110747300 | Closed; not replayable |
| 5 Nov / 1793836800 | P2 | 26395133 | 88267854452204402030 | 88267854452204402031 | Closed; not replayable |
| 12 Nov / 1794441600 | P3 | 26445399 | 117629774261305878936 | 117629774261305878936 | Closed; not replayable |
| 19 Nov / 1795046400 | P3 | 26495642 | 174132054687030547450 | 174132054687030547451 | Closed; not replayable |
| 26 Nov / 1795651200 | P4 | 26545881 | 142576578545684685703 | 142576578545684685704 | Closed; not replayable |
| 3 Dec / 1796256000 | P4 | 26587779 | 213746385823757213296 | 213746385823757213297 | Before 8 Dec vote; subsequently zero |
| 10 Dec / 1796860800 | P5 | 26607743 | 276474050250611309767 | 276474050250611309768 | Current week, still unclaimed at pin |

For **each** row, actual locker claims in the scanned period are **0 FXS wei**, subsequent bridge amounts are **0 FXS wei**, and new distributor receipts are **0 sdFXS wei**. The funded recipient allocation is unresolved, not an entitlement of zero. No other token/campaign contributes a known amount in this configured-market inventory.

The first seven observations are the last Ethereum block before the next Thursday. December 3 needs a different observation: the vote at block **26587780**, timestamp **1796760791** (8 December 20:13:11 UTC), changed `claimable` from `213746385823757213296` at block **26587779** to **0**. It remained zero at the week's last block **26596069**. December 10 is a partial-week observation, not a final amount.

The [verified contract source](https://etherscan.io/address/0x000000060e56DEfD94110C1a9497579AD7F5b254#code) requires `_claim`'s period to equal `getCurrentPeriod()` and rejects a current-period vote (`currentPeriod <= lastVote`). `_updateBountyPeriod` carries unspent campaign funds forward. Consequently, summing these historical simulations would repeatedly count rolled-over funding. `lastUserClaim(locker,67)` remains **1791417600** at block **26607743**. Restoring automation must claim an eligible current week **before** changing that week's gauge vote.

## Original voters and delegations are retained

The proposal titles define two incentive weeks each. The ledger does not substitute today's proposal or today's delegators. Its JSON stores all voter addresses, ballot IDs/IPFS references, choices, reported voting power, strategy parameters, full delegator lists and all pin hashes.

| Proposal | Snapshot link / title | Ethereum snapshot | Ethereum creation pin | Fraxtal snapshot | Ballots | DAO delegators |
|---|---|---:|---:|---:|---:|---:|
| P1 | [15–28 October](https://snapshot.org/#/sdfxs.eth/proposal/0xd64a088dfd610c03140a596979655222a62b6853a4ac781d12115f5af786e93c) | 26144549 | 26144624 | 42307038 | 2 | 308 |
| P2 | [29 October–11 November](https://snapshot.org/#/sdfxs.eth/proposal/0x85460b39557ea1931cebab701b1684a30007aea857ac6bf06a48a498f7a42ba8) | 26245024 | 26245057 | 42911844 | 3 | 308 |
| P3 | [12–25 November](https://snapshot.org/#/sdfxs.eth/proposal/0xe4f714e7b751e01959aea8618a9921d31f239554eb8b120901186dc41d4da4e8) | 26345496 | 26345513 | 43516638 | 3 | 308 |
| P4 | [26 November–9 December](https://snapshot.org/#/sdfxs.eth/proposal/0x0d32c129ceea51c12bacf857463bffd1156e01b90d5a42e1e6348c98744ee92c) | 26445997 | 26446012 | 44121444 | 2 | 308 |
| P5 | [10–23 December](https://snapshot.org/#/sdfxs.eth/proposal/0x9686740a5db66a5f5d4f320469de6ad0afd108b459c0d2e8faf6600a5937cc2c) | 26546480 | 26546513 | 44726244 | 2 | 309 |

DAO delegation address `0x52ea58f4FC3CEd48fa18E909226c1f8A0EF887DC` casts choice **57**, the campaign gauge, in every proposal. The other direct voters select other gauges. Auto-voter delegation address `0x0657C6bEe67Bb96fae96733D083DAADE0cb5a179` has one delegate in each proposal, but no accepted ballot here; that delegate must not automatically receive the DAO's pool.

Independent RPC reconstruction enumerated the space's `SetDelegate` events from registry creation block **11225329** through **26546513** and queried `delegation(user,space)` for every candidate at each proposal's creation pin. Registry `0x469788fE6E9E9681C6ebF3bF78e7Fd26Fc015446` confirms the cached 308-wallet sets for P1–P4. P5 adds **`0x40f7085841034f752F17592875703EB5032f2B42`**. The repository cache stops at **26534640** (1 December), so it cannot serve P5 until refreshed; the generator fails closed instead of dropping this wallet. Historical individual voting-power scores still require a full allocation run after funding and policy approval.

## Existing balances cannot fund a new tree

Fraxtal distributor `0xAeB87C92b2E7d3b21fA046Ae1E51E0ebF11A41Af` holds **3519811995067636160463 sdFXS wei**, unchanged between blocks **45011191** and **45095332**. The token is `0x1AEe2382e05Dc68BDfC472F1E46d570feCca5814`.

The tree at `bounties-reports/1791417600/sdTkns/sdtkns_merkle_252.json` recomputes to active root **`0xf4d35c654df01c2ad545615ce4c7eb2e25a69caa58a8235c72fb54c325465b12`**. Its 51 account/token pairs minus pinned `claimed` values total **2463510173561085167113 sdFXS wei** outstanding. Of the remaining **1056301821506550993350 sdFXS wei**, **1056301819325980556116** belongs to earlier allocations or funded weeks missing a tree, and **2180570437234** is net rounding residue. The check reserves the entire balance, subtracts only legitimate claims after the reserve pin, and requires new funds for cumulative increases. Restoring those older liabilities needs a separately reviewed corrective allocation; this PR does not release their reserve.

At block **45095332**, voter recipient `0x6Bd5A9D7f683Db92F45fEd77b2291139E854bf20` still has **0 native FRAX, 0 WFRAX and 0 sdFXS**, matching the earlier block **45011191** observation. Botmarket `0xADfBFd06633eB92fc9b58b3152Fe92B0A24eB1FF` has **80463826366770269553 FXS wei** at Ethereum block **26607743**, but the identical amount was already present at **26148150**, before the 8 October claim. The reconciliation below traces it to earlier voter rewards, with only **3212 wei** left unattributed; it is not the missed-period total.

The post-baseline scan finds only the baseline cycle:

- Ethereum block **26148151**, [claim transaction](https://etherscan.io/tx/0x3e6c5f8c26ae87bf827e1a6c19046fbb627bae7fe133bc83a10129122828c45f): **50658679243785007455 FXS wei**, period **1791417600**.
- Ethereum block **26148173**, [bridge transaction](https://etherscan.io/tx/0xe44092017f390d92ee144c7f7d3dbe27c8c20f4788abce1c574510d67b380f2a): the same **50658679243785007455** integer amount exits Botmarket and is deposited to the voter recipient through the Fraxtal portal.
- Fraxtal block **42329370**, [distributor receipt](https://fraxscan.com/tx/0x968bcd41805e56a0d077c301e0a5a6ca5b60396bbdea7992d47d06216ef9e6fb): **87636873749278031866 sdFXS wei**. This is an observed baseline-cycle receipt, not a conversion-rate assumption for the backlog.

Ethereum logs cover **26140000–26607743** inclusive; Fraxtal sdFXS incoming logs cover **42303444–45095332**. There is no later incoming distributor transfer. All 68 Ethereum campaigns were inventoried at **26593651**; only campaign 67 has an end date after the baseline. Configured Frax L2 markets have `nextID=0`: Arbitrum at **532389777**, Base at **69056516**, Optimism at **160701451**. No Frax V2 address is configured in the inspected registry. Other unconfigured markets remain outside this evidence.

## The distributor surplus belongs to older voters

A separate lifetime scan from block 0 to **45095332** reconciles **8537790557517084684873 sdFXS wei received − 5017978562449448524410 paid = 3519811995067636160463 held**. All outflows are claims. Every one of the 56 dated trees recomputes correctly, all 52 accepted nonzero root events match a stored tree, and `claimed(account,token)` for all 57 historical accounts agrees with the 186 claim events.

| Older obligation | sdFXS wei still reserved | Evidence |
|---|---:|---|
| 14, 21 and 28 August 2025 allocations dropped by the September reset | 459614604989466129922 | Accepted August tree, account-level reconciliation and reset at Fraxtal block 25909532 |
| 23 April 2026 funding, no tree | 168676215932208425762 | [Receipt](https://fraxscan.com/tx/0x7b941a4b3d5ae0546094b36fce5a1b23dc257b0b2cbbc9d85db2d780a738ab61), block 35071729 |
| 30 April 2026 funding, no tree | 305819357136716292716 | [Receipt](https://fraxscan.com/tx/0x5219587404c9555ccfc3b978a683f22470f1029dc459dd37db17800dec548d52), block 35376041 |
| 4 June 2026 funding, no tree | 122191641267589707716 | [Receipt](https://fraxscan.com/tx/0x859c6ae617d1f5fa4bf4222e2b0c0584d86bc0643a27087829c527b2699b579f), block 36928819 |
| **Older liabilities** | **1056301819325980556116** | No portion allocated to October–December |
| Net historical rounding residue | 2180570437234 | Balance less active claims and older liabilities; not an approved allocation |

The August trees added **243295712999999972605**, **112866561999999982938** and **134032339999999994027 sdFXS wei**, respectively, for a cumulative **490194614999999949570**. Two accounts absent from the current tree already received **30580010010533819648**. Subtracting that payment leaves the **459614604989466129922** additional liability above. For accounts also present in the current tree, restore the August cumulative allocation on top of later rewards and subtract lifetime `claimed` once. Subtracting their August payments again would underpay them. `augustAccounts` records that calculation for each affected account; it does not guess which week's award a cumulative payment consumed.

The [reset transaction](https://fraxscan.com/tx/0x144b3c00408c2936766b9882771d16a318af0d87bf109a566b6e12ef4278798c) at **25909532** replaced August root `0x2e8cf213b792ab1be79206a124812ce4d366250523f658786e6b9bbad485cf64` with September-only root `0x6bb7b24bc1b48f37e4bb20037e027effc38aaaace0aafb26e97d5e986df43dc9`. The historical generator at revision `002d3b03a21ca01a07b31ddc94af385996f1bfb7` loaded only the immediately previous week's file and silently started empty when that file was absent. There is no 11 September artifact. Subsequent cumulative additions did not restore the lost August allocations. The April and June receipt amounts likewise never entered a later tree; the lifetime arithmetic accounts for them separately.

## Botmarket holds three older reward balances

All **622 incoming and 290 outgoing FXS transfers**, from block 0 through Ethereum **26607743**, reconcile to **80463826366770269553 wei**. The unmatched claim flows are:

| Period / campaign | FXS wei left | Claim evidence and intended pool |
|---|---:|---|
| 13 March 2025 / 49 | 359366948062975202 | [Claim](https://etherscan.io/tx/0xa63c3b0d12978c61b0b3e71da1f321407afabe368b14c49f60947a41ab58a85a), block 22039024; March Frax voters |
| 21 August 2025 / 48 | 3000000000000006224 | [Claim](https://etherscan.io/tx/0x03dd28b9a3b5c542764d9fbc00bde1825bf625cd02960f209e8e1c050d36461d), block 23187241; FLE FRAX/FXS gauge voters |
| 9 July 2026 / 67 | 77104459418707284915 | [Claim](https://etherscan.io/tx/0x7dd279c2111890633f0474367df201fb58bb1da8afa267bffdaaa02fa1a49f63), block 25495487; Convex stkcvxeUSDFRAXBP voters |
| Unattributed reconciliation residue | 3212 | Net historical rounding/mixed-workflow residue; no wallet assigned |
| **Total** | **80463826366770269553** | Existing voter funds, not a compensation budget |

August claimed **112183762900909922384 wei**, but its [withdrawal](https://etherscan.io/tx/0xeb62d5f0f7760448dc7669383e95d23db665793cac69144011c621048b28a892) at **23193375** moved only **109183762900909916160**. July's claim was not forwarded and has no matching Fraxtal receipt or tree. March's other three campaign claims were forwarded, while campaign 49 stayed behind. March's existing report nevertheless included that gauge in the split of actually converted funds: a corrective per-wallet allocation must net those prior legacy awards to avoid double payment. The original older proposal IDs and metadata are retained in `originalOlderProposals`; exact corrective scoring remains open.

## A weekly-claim estimate avoids counting rolled-over funds twice

The sequential counterfactual inserts a locker claim at each week's final observed Ethereum block, except 3 December, which is claimed immediately before the 8 December vote. It keeps observed votes, top-ups and other claimants' claim times fixed, recalculates their payouts and subsequent campaign budgets, and applies the actual 4% fee with contract integer rounding. A control with no inserted claims reproduces all nine observed third-party claim amounts and the final cumulative `amountClaimed` exactly. The JSON includes each input state, control output and counterfactual output.

| Period | Net FXS wei under weekly claims | Historical sdFXS quote wei | Fraxtal quote block |
|---|---:|---:|---:|
| 15 October | 68227735580942606602 | 127791289547220162754 | 42908244 |
| 22 October | 91775624745972222917 | 170742432068700579313 | 43210644 |
| 29 October | 156711615327611780727 | 286397416648791920747 | 43513044 |
| 5 November | 66757908016957416036 | 123170945227010253075 | 43815444 |
| 12 November | 82796591680337429105 | 153971968947507751567 | 44117844 |
| 19 November | 111098270958991226459 | 205028655726349301895 | 44420244 |
| 26 November | 90333691913728890945 | 139182858792150286345 | 44722644 |
| 3 December | 122926308208301980932 | 187704714575261621359 | 44975034 |
| **Total** | **790627746432843553723** | **1393990281532991877055** | Separate historical pool states |

These are **policy estimates, not claimable arrears, receipts or approved entitlements**. They assume FXS bridges 1:1 into FRAX as in the October receipt, then quote WFRAX → sdFXS via pool `0x3df1658e3e76d14ef3c4d410829ea7575bb83b9b` at each historical timestamp. They exclude gas and bridge latency and do not propagate hypothetical swaps into later pool states or predict changed voter behavior. The total is **790.627746432843553723 FXS**, quoted as **1393.990281532991877055 sdFXS** across those historical states. The 10 December current opportunity is excluded from this closed-period estimate.

At Fraxtal **45095332**, the entire Botmarket balance quotes as **123.536596084339126569 sdFXS**. Even if its old owners and the distributor's older liabilities were improperly ignored, the apparent surplus plus that quote would still fall **214.151863942101757136 sdFXS** short of the historical estimate. With those liabilities respected, there is no material free funding. An alternative policy denominated in FXS would fund **790.627746432843553723 FXS**, quoted at **1104.204748891974864319 sdFXS** at the final pin. That is a different settlement policy and also needs new funds and approval.

## Updater authority does not resolve funding or execution approval

AllMight V2 `0xDBd24b092f686b12650EC1450e3A7138F714506c` is an authorized distributor updater and the timelock is **0** at Fraxtal **45097714** (`0xf4ac60a32dd7adc67b4d7582e47034ed2512739ad4415e86a961b2b31403277b`). The [grant transaction](https://fraxscan.com/tx/0x5e067614c249095e5d764ee0be51d085824b1652acba271d241f0412260e2272) at **45093738** enabled V2 and disabled the old updater. Another distributor-updater grant is therefore not required at that pin. This check does not verify the complete operator/Guard execution route or authorize a root update.

## Reproducibility and code provenance

The ledger's final pins are Ethereum **26607743** (`0x923aa057f44125c1a0d2122cb7033abd2cff5223db29449816883e3a02542bf8`) and Fraxtal **45095332** (`0x5aa26d8cf8c223d57e8e5934076789fda2057722f8c7b4251a9f340f740f0804`). Earlier reserve pin **45011191** has hash `0xd2c833ed74e0dee0ce0db3eeb5fdf19174c920406f62a07e4f601d0706c4482b`. Every weekly Ethereum observation, Snapshot block and delegation block has its hash in the JSON.

Source revisions: bounties-report base **`9eda56a571bc24108a033d719bc55278cc0f8a4b`**, implemented safeguards and forensic source snapshot **`e1279db9a825b98b1f7f5db9681c068fe8b6e63b`**, automation-guard **`d584221347d9d80b9e6ad6f969745d8c33cad9a9`**, automation-jobs **`32e676383812f2df0592549a35e66d2dd76ae619`**. The worktree is `fix/eng-2349-sdfxs-catchup`. The separate earlier publication worktree was based on **`e4e68e42b7e7e265c8566cf079df3710482fdbcb`**; only these five files' publication changes were carried over:

- `.github/workflows/sdtokens-merkle.yaml`
- `README.md`
- `script/helpers/verifyOnchainRoot.ts`
- `script/sdTkns/generateUniversalMerkleFrax.ts`
- `script/test/unit/verifyOnchainRoot.test.ts`

The dirty main checkout was not edited. Its status and binary-diff SHA-256 fingerprints remain `45b14ce5997b2ec8c4b64a09c2b9f64eeb3b0bfd6b03b72df88f2f953ef32b5b` and `c9616e83ecc58f029c0fa982c352372f97b856b6980693e53cef56f9076a79fc`; no `legacyRecipientsSplit` changes were imported.

Run the local checks with `pnpm test`. Historical-fixture tests exercise explicit proposals, exact integer splits, direct-voter exclusion, overlapping funding windows, unchanged `latest`, active-root publication, missing/reduced entitlements and funding rejection. Positive controls use explicitly mocked **new** funding and asymmetric scores; they do not demonstrate production readiness. A separate real RPC check at reserve/funding blocks **45011191/45095332** accepts the unchanged October tree and rejects a **1 wei** increase: required balance **3519811995067636160464**, actual **3519811995067636160463**. The read-only publication CLI accepted the October tree at **45095627**. The full local suite passes; three existing tests remain skipped. Actionlint without ShellCheck passes; full actionlint retains the same three pre-existing quoting warnings. The repository has no installed TypeScript compiler for a separate `tsc` check.

## Approval and attribution still block production

1. Decide whether and how to compensate closed-week opportunities, including denomination and claim/conversion timing, and provide new funding. The sequential estimate is not an approved entitlement; do not sum standalone observations or allocate everything to current voters.
2. Review a separate restoration of August 2025 cumulative awards and the three funded missing trees. Score the older Botmarket rewards against their original proposals, net March's existing legacy allocations, and decide treatment of both rounding residues. Do not spend these pools on October–December compensation or bypass the reserve gate.
3. Refresh the P5 delegation cache, reconcile actual claim/bridge/conversion receipts into exact per-period **sdFXS** manifests, and run historical recipient scoring. The ledger is not such a manifest.
4. Confirm any other incentive sources outside the configured-market inventory. This record does not assign an invented zero to unknown sources.
5. Recheck live root, claims, funding and keeper permissions, then obtain separate approval for funds movement, root activation and publication. No workflow activation or production execution is authorized by this PR.
