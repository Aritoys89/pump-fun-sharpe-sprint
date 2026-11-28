# Steady Hand — a Sharpe-first pump.fun paper-trading bot

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Aritoys89/pump-fun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Aritoys89/pump-fun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

An entry for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) competition on [make.fun](https://make.fun), where a paper-trading bot is ranked by its **hourly Sharpe ratio** on a recorded 6-hour pump.fun replay — steady, controlled gains beat one lucky moonshot.

## Strategy

The Sharpe ratio punishes variance, so Steady Hand trades like a metronome
instead of a gambler:

- **Confirmed momentum only.** A curve becomes a candidate only once it is at
  least ~900 slots old and holds at least 14 SOL of real reserves. Over the
  rolling ~1,200-slot window it must show at least 14 trades from at least 7
  distinct buyers, buy volume at least 1.6× sell volume, no single buyer
  above 45% of buy volume, and a price up 4–45% across the window (rising,
  but not already vertical).
- **Small, uniform stakes.** Every entry risks the same ~0.065 SOL of the
  10 SOL paper account, at most 5 positions at once, at most 3 entries per
  mint, with a long cooldown after each exit — breadth across 20+ mints
  instead of conviction in a few.
- **Mechanical, quick exits.** Take profit at +9%, a stop-loss at −5.5%, a
  trailing stop that arms at +5% and fires on a 4.5% give-back from the peak,
  and a hard time stop after ~4,200 slots. The account spends most of its
  life in cash, which keeps the hourly equity marks smooth.
- **Drawdown brake.** If marked equity falls 3% below its running peak, new
  entries pause for ~3,600 slots so a bad patch cannot compound.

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
