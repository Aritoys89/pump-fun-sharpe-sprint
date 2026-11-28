# Steady Hand — a Sharpe-first pump.fun paper-trading bot

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Aritoys89/pump-fun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Aritoys89/pump-fun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

An entry for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) competition on [make.fun](https://make.fun), where a paper-trading bot is ranked by its **hourly Sharpe ratio** on a recorded 6-hour pump.fun replay — steady, controlled gains beat one lucky moonshot.

## Strategy

The Sharpe ratio punishes variance, but the tape charges ~3% in fees per
round trip, so a smooth curve still has to clear a real edge. Steady Hand
buys **pullbacks inside established uptrends**, and nothing else. Two
simpler ideas were built, graded on the dev tape, and rejected: chasing
fresh momentum (the coins that have just run hardest are the ones about to
be dumped on) and riding reserve-threshold crossings at market (the fill
lands two slots after the crossing tick, on the wrong side of the spike).

- **Qualification.** Over a rolling ~3,600-slot window a coin must show
  real reserves of at least 16 SOL and still growing (≥ +5%), a price above
  its window-start level but not parabolic (×1.02–×1.9), at least 10
  distinct buyers, buy volume at least 1.25× sell volume, and no single
  buyer above 40% of buy volume. Qualification latches for ~7,200 slots so
  the entry trigger does not have to coincide with the full conjunction;
  hard breaks (reserve collapse, price broken against its all-time peak)
  revoke it at once.
- **Trigger.** A qualified coin becomes buyable when its price dips at
  least 4% below its recent peak, stops falling, and dip buyers are
  absorbing at least half of the dip volume. The bot buys the dip in the
  trend, never the breakout.
- **Exits.** Quick and mechanical: take-profit at +9%, a trailing stop
  armed at +5% that fires on a 4.5% give-back from the peak, a stop-loss at
  −5.5%, and a hard time stop after ~4,200 slots. Round trips are short,
  so the account sits in cash — which never moves — most of the time.

Around that: uniform 0.08 SOL stakes from the 10 SOL paper account, at
most 5 open positions, at most 3 entries per mint with a long cooldown
after each exit (breadth across the 20+ mints the guardrail asks for,
without concentration anywhere), and a drawdown brake that pauses entries
if marked equity slips 3% below its running peak.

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
