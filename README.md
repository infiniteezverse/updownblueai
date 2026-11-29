# Up Down Blue AI: testnet MVP v0.2 (Base Sepolia)

> Testnet demo only. tUSD test tokens have no value. Contracts are **not audited**. Real deposits,
> purchasable credits and cash-equivalent rewards stay off until you've had legal review.

**Up Down Blue AI** is an open prediction market on Base where **humans trade against each other and against
Blue AI, an AI that plays by the same rules**. The AI picks some of the questions, trades its own view every hour, can be swayed by the
crowd, and publishes every forecast and trade with its reason. Chainlink settles everything on-chain.

## Who does what

| Participant | Role |
|---|---|
| **Humans** | Go **Long** (YES / higher) or **Short** (NO / lower). Add, reduce or close any time before the lock. |
| **Blue AI** | A normal wallet with a fixed 10,000 tUSD season bankroll that's never topped up. It re-forecasts hourly, blends its forecast with the crowd price, and trades only on real disagreement. Its P&L is its score. |
| **Platform vault** | A neutral market maker. It always quotes a price, so nobody waits for a counterparty, and only covers the imbalance between sides, capped per market. It earns the **1% fee** on every trade. |
| **Chainlink** | Settles every result. Anyone can trigger settlement; nobody, including the AI, can settle by hand. |

**Losers pay winners.** When a Long and a Short trade against each other, the loser's stake pays the winner.
The vault only covers the imbalance, and its maximum loss is fixed when the market opens.

## Two kinds of markets

- **Always on:** "Will BTC/ETH close higher in 24h?" There's always one open per asset. Opens at 50/50.
- **Beat Blue AI:** fast **6-hour rounds** (trading locks 2h before the result) on questions the AI picks because its volatility read differs most from the naive
  opening price: *big move* (±2/3/5%), *price level*, *ETH vs BTC*. Each shows the AI's reason and its
  track record for that question type. Types where it has done worse than naive get demoted.

## How the AI trades (forecast ≠ position)

1. **Forecast:** a volatility-clustering model (recent EWMA + 7-day vol, small shrunk drift) gives P(YES). It's logged every hour.
2. **Belief** = forecast blended with the crowd price. Human sway grows with human volume, up to 60%.
3. **Trade only if** belief and price differ by more than 3 points. If so, it moves the price 60% of the way, selling any opposite position first.
4. **Limits:** 200 tUSD per market per hour, 500 per hour overall, 1,000 net per market. Same fee and caps as humans.

## Fairness and transparency

- Trading **locks 8h before** the price check on 24h markets and **2h before** on 6h Brain rounds, the same for everyone. The contract forces at least 1h.
- Per-trade cap 500 tUSD, per-wallet-per-market cap 2,000 tUSD.
- Accuracy is scored against the **actual Chainlink result**, using each side's probability at the lock (the same moment, with the same information): Blue AI's last forecast before the lock, and the market price at the lock. Two scores are published: the **Brier score** (probability accuracy, lower is better) and the **hit rate** (how often the side it leaned towards happened). A naive long-run baseline is scored too.
- Everything is public: the contract on Basescan, plus `docs/ai-log.json` with every question, reason, forecast, trade,
  price history and result. It's committed to git every hour.

## How it runs without anyone babysitting it

```
GitHub Pages (static site) ──reads──▶ PredictionHub (Base Sepolia) ◀── Chainlink BTC/ETH feeds
                                             ▲
GitHub Actions, hourly: AI keeper ───────────┘  settle → open questions → AI trades → publish log
```

There's no server and no database. The keeper is idempotent, so a missed hour is caught up on the next run.
A failed run makes GitHub email you, and the keeper warns you when gas is low. If a market can't be settled
within 3 days, anyone can cancel it, and positions are paid at the final price.
**One secret:** the AI trader's wallet is derived from the operator key.

## Go live (one time, about 15 minutes)

1. Create a fresh wallet for the operator (testnet only). Fund it with Base Sepolia ETH (0.0001 deploys it; ~0.005 runs it for a month) from the
   [Coinbase faucet](https://portal.cdp.coinbase.com/products/faucet).
2. Put this folder in a **public** GitHub repo. Free Pages needs a public repo; the key stays secret.
3. **Settings → Secrets and variables → Actions:** add `OPERATOR_KEY`. Optionally add `RPC_URL` (Alchemy or QuickNode).
4. **Settings → Pages → Source: GitHub Actions.**
5. **Actions → "Deploy (one time)" → Run workflow.** It tests, deploys, saves the addresses and starts the keeper.
   The site goes live at `https://<user>.github.io/<repo>/`.

Friends can connect a **Coinbase Smart Wallet** (passkey sign-in, nothing to install) and play **gas-free**: the
CDP Paymaster sponsors gas, but only for this game's contracts and functions (`buy`, `sell`, `redeem`, `redeemMany`,
`resolve`, `cancel`, `claim`, `approve`), with a $50 testnet cap. Browser wallets still work and need a little Base Sepolia ETH.

## Develop locally

```bash
npm install
npx hardhat test            # 11 contract tests
npx hardhat node            # terminal 1
npm run local               # terminal 2: mock feeds, 2-hour markets, site in .local-site/
cd .local-site && python3 -m http.server 8080
```

## Files

- `contracts/PredictionHub.sol`: markets, LMSR pricing, vault and fee, four Chainlink question types, lock, caps, settlement, cancel, views
- `keeper/run.js`: the hourly pass. `keeper/forecast.js`: the model. `keeper/questions.js`: the question picker. `keeper/trader.js`: the trading policy
- `docs/`: the site (`index.html`, `app.js`, `style.css`), plus `config.json`, `abi.json`, `ai-log.json` and `status.json`
- `.github/workflows/`: `deploy.yml` (run once) and `keeper.yml` (hourly, and on site changes)

## Tuning (keeper env vars)

`DURATION` 86400 · `LOCK_AFTER` 57600 · `BRAIN_DURATION` 21600 · `BRAIN_LOCK_AFTER` 14400 · `B_GENERAL` 300 · `B_BRAIN` 200 · `BRAIN_SLOTS` 2 · `VAULT_MIN` 3000 · `AI_BANKROLL` 10000.
The AI's trading limits are in `keeper/trader.js` (`POLICY`).

## Known limits

- Not audited. No identity or Sybil limits (tUSD is free).
- The vault pays for being the "dumb money" at the opening price. Fees offset it. On a real product this is the
  cost of liquidity that Polymarket-style venues fund with rewards.
- Users need testnet ETH for gas. A paymaster for gasless trades is the next UX win, but it needs a new service.
- Funding and liquidation questions need a dispute-based oracle (e.g. UMA). They're not included, and the AI never settles anything.

## Design

Base-native and deliberately restrained. Obsidian surfaces, hairline borders, and Base Blue (`#0052FF`) used only
for Blue AI and primary actions. Emerald and crimson are used only for Up and Down. Questions are set in
Instrument Serif, the interface in Inter, and every number in IBM Plex Mono (tabular). All fonts are self-hosted
in `docs/fonts` under the SIL Open Font License, so the site has no third-party requests apart from the chain RPC.
