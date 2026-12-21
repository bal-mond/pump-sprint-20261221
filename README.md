# pump-sprint-20261221

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/bal-mond/pump-sprint-20261221/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/bal-mond/pump-sprint-20261221/reward.svg)

Deterministic paper-trading bot for the make.fun "Pump.fun 6H Paper Sprint
(Dec 21)" bounty (`pumpfun-replay` template, `pumpfun-forward-6h`, ranked by
net PnL). Paper money only; no real funds are traded.

## Strategy

- **Early momentum entry**: only curves 30–600 slots old with 3–35 SOL of
  real reserves, at least 1.5 SOL net inflow over the last 35 slots, 6+ buys
  from 5+ distinct wallets, buy/sell ratio ≥ 3, no single buyer over 55% of
  buy volume, price up 5–60% over the window and within 6% of its high,
  accelerating recent flow, no creator sell, and never above 3.5× the create
  price (no late chasing).
- **Sizing**: first buy up to 0.12 SOL (respecting the 1%-of-reserve order
  cap), then tranches added only while price/flow confirm and the position
  is not losing, up to a 0.25 SOL target (0.5 SOL for the strongest signals).
  Total exposure capped at 2.5 SOL of the 10 SOL bankroll; at most 5 open
  positions (harness cap).
- **Exits**: hard stop-loss at −12% of cost, take-profit ladder banking 50%
  at +25% and 45% of the remainder at +70%, trailing stop after +18%
  (exit at 82% of peak value), plus flow-reversal, creator-sell, staleness
  and time-limit exits.
- **Guardrail pacing**: if distinct traded mints lag a 30-coin pace over
  the 6 hours, a tiny 0.02 SOL probe round trip on a liquid curve keeps the
  20-coin minimum comfortably met.

The bot is a pure function of the batch stream — no clock, no randomness,
no network — so both graded executions produce identical action logs.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored
