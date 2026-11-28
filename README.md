# Steady Hand — a Sharpe-first pump.fun paper-trading bot

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Aritoys89/pump-fun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Aritoys89/pump-fun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

An entry for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) competition on [make.fun](https://make.fun), where a paper-trading bot is ranked by its **hourly Sharpe ratio** on a recorded 6-hour pump.fun replay — steady, controlled gains beat one lucky moonshot.

## Strategy

The Sharpe ratio punishes variance, but the tape charges ~3% in fees per
round trip, so a smooth curve still has to clear a real edge. Two engines
share the account:

- **Threshold riders (the profit engine).** When a coin's real SOL reserve
  crosses 32 SOL for the first time, the crossing itself is the signal.
  Measured on the dev tape, buying that moment and riding with a wide
  trailing stop averaged strongly positive, while waiting even a minute
  gave the edge away: the run either continues at once or it was never
  there. Riders stake 0.12 SOL, take no fixed profit — half the position is
  banked at +60% to smooth the hourly equity marks, the rest rides a 22%
  trailing stop with a 25% hard stop underneath.
- **Pullback fillers (guardrail insurance).** A place only counts with
  round trips on at least 20 distinct mints, so a second, deliberately
  tiny strategy keeps the mint count climbing: coins that prove an
  established uptrend over a ~3,600-slot window (deep and growing reserves,
  at least 8 distinct buyers, buy flow ahead of sell flow, no single buyer
  dominating), bought at 0.015 SOL when their price dips at least 3% off an
  aged peak, stops falling, and starts bouncing with dip buyers absorbing
  the selling. Exits are tight (+5% take-profit, −3.5% stop, short time
  stop), so the fillers' expected bleed is a few thousandths of a SOL.

Around both engines: at most 5 open positions, most capital in cash most
of the time, and a drawdown brake that pauses the filler engine if marked
equity slips 3% below its running peak.

The bot is fully deterministic: every decision comes from the batch stream
(slots, reserves, trade events) — no clock, no randomness, no network — so
repeated executions produce identical orders.

## Layout

- `main.ts` — the strategy (the graded entrypoint, run as `node main.ts` on
  Node 22).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` protocol shim,
  copied unchanged from the competition kit.

## License

MIT — see [LICENSE](LICENSE).
