# Adversarial review: Up Down Blue AI (testnet)

Internal review, 29 Nov 2026. **This is not an audit.** Get an independent audit before any real value is involved.
Scope: `contracts/PredictionHub.sol`, the keeper (`keeper/`), the site (`docs/`), and the live Base Sepolia deployment.

## Findings

| # | Area | Finding | Severity | Status |
|---|---|---|---|---|
| 1 | Oracle | If a Chainlink feed stalled, a market could settle on the first price published hours after the close (a "stale-forward" result). | Medium | **Fixed in v0.3 source:** the closing round must land within 2h of the close. Otherwise cancel opens after 1 day and pays at the final market price. Needs a redeploy (see below). |
| 2 | Oracle | The first round of a new Chainlink phase can't prove it's the *first* round after close, so it can't be used to settle. | Low | By design: such markets fall back to cancel. Tested. |
| 3 | Economics | **Stale-price arbitrage.** The market maker's price only moves when someone trades, so after a big spot move a fast trader can buy the now-likely side cheaply before Blue AI's next hourly update. | Medium (vault cost) | Capped by design: the vault's loss per market can never exceed its subsidy (tested with 10 colluding wallets). Mitigations: shorter entry windows, more frequent AI updates. |
| 4 | Economics | **Sybil wallets.** tUSD is free, so the 2,000 per-wallet cap can be bypassed with many wallets. | Low (testnet) | Vault loss still capped. Leaderboards can be gamed until identity or real stakes exist. |
| 5 | Admin | Can the owner take traders' money? | n/a | **No.** `withdrawFromVault` is limited to the vault's own balance. Escrow owed to traders is never in it (tested by draining the vault first, then paying every winner). |
| 6 | Settlement | Double settlement, double redemption, trading after settlement. | n/a | All rejected (tested). |
| 7 | Rounding | Can dust trades extract value? | n/a | No: costs round up and refunds round down (tested with repeated dust round-trips). |
| 8 | Keeper | **GitHub's hourly schedule did not fire in the first hours after launch.** New repos' schedules can lag or skip. | Medium (liveness) | Monitored. Players can always settle from the site, so results never depend on the keeper. Only new markets and AI trades wait. |
| 9 | Keeper | A secret pasted with a trailing newline broke the run, and the error echoed the key. | High (fixed) | Key now trimmed and format-checked, and every log and status line is redacted. The exposed key was rotated and its contract roles moved. |
| 10 | Keeper | Two runs close together (manual + scheduled) let Blue AI trade twice in an hour. | Low | Bounded by the dead-band, per-run budget and per-market exposure cap. |
| 11 | Front end | Text from the AI log and on-chain questions rendered as HTML. | Low | All rendered text is escaped. |
| 12 | Config | ABOVE questions assume 8-decimal feeds. | Low | True for the BTC/USD and ETH/USD Base Sepolia feeds used. Check this before adding feeds. |

## Tests added (17 total, all passing)

Stalled feed is rejected and cancel opens · new-phase round can't settle · no double settle, redeem or post-settlement trade ·
owner can't touch trader escrow · Sybil whale can't push the vault past its subsidy · dust round-trips can't extract value.

## Deploying v0.3

The hardened contract (finding 1) is in this repo but **not yet deployed**. The live markets still run on v0.2, which uses
a 3-day cancel and no settle window. Deploying v0.3 means a new hub address. Markets open on v0.2 then need to be settled and
collected on the old contract, so deploy at a quiet moment, after the open rounds close.
