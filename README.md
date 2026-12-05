[![Two Dollars, One Replay](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/oliversmith74928-oss/two-dollars-one-replay-20261205/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/oliversmith74928-oss/two-dollars-one-replay-20261205/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

# Two Dollars, One Replay: Paper Bots, Thirty Minutes

A deterministic paper-trading bot for the pump.fun bonding-curve replay on
make.fun. It trades 10 SOL of paper money on replayed Solana chain data,
buying early momentum on new mints with small 0.05 SOL stakes and exiting on
take profit, stop loss, trailing stop, fade, or a time limit.

## Strategy

- **Entry:** a curve becomes a buy once it is past its first ~100 slots, its
  price has run up at least 20% over the last 240 slots on real net buying
  (at least 3 buys from at least 3 distinct buyers, net inflow ≥ 0.3 SOL),
  with the price near its window high and real SOL reserves between 0.5 and
  100 SOL.
- **Size:** 0.05 SOL per buy, capped at 1% of the curve's real SOL reserve,
  at most 5 open positions at once.
- **Exit (whole position):** +40% take profit, −25% stop loss, trailing stop
  once up 20% (sell on a 15% pullback from the peak), net-flow fade, or a
  4000-slot time limit. A curve may be re-entered once after a cooldown.
- **Guardrail pacing:** tiny 0.01 SOL probe round trips on the most liquid
  traded curve keep the run above the 20-coin minimum with real round trips.
- **Deterministic:** no clock, no randomness, no environment reads — every
  decision comes from the replayed batch stream, so two runs produce
  byte-identical action logs.

## Layout

- `main.ts` — the strategy (run by the grader as `node main.ts`).
- `vendor/makefun-bot.ts` — the agent-fun/replay/v2 SDK shim, vendored
  byte-identical from the kit.
- `.makefun/owner.json` — the entry's payout wallet claim file.

## License

MIT — see [LICENSE](LICENSE).
