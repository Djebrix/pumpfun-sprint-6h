# Pump.fun Sprint 6h

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Djebrix/pumpfun-sprint-6h/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Djebrix/pumpfun-sprint-6h/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

Entry for [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on make.fun: a bot that paper-trades pump.fun memecoins on a replay of fresh chain data, ranked by net PnL over 6 hours.

## Strategy

Two-tier **curve-progress + whale-flow level entry with a retest**, in `strategy.ts`:

- A coin becomes a candidate when its real SOL reserves cross a threshold (early
  liquidity) — 5 SOL for the broad tier, 25 SOL for the selective tier.
- Entry only after the price pulls back from the highest price seen since the crossing
  (25% broad, 15% selective), while the price stays above its create price and the recent
  tape shows whale-sized buys (>= 0.5 SOL) from several distinct wallets. Buying the
  pullback, not the spike, makes the 2-slot fill latency work for the bot.
- One fixed stake per coin (0.05 SOL broad, 0.15 SOL selective, clipped by the 1% of
  real reserves rule), sold in full at one take-profit (+50% broad, +75% selective),
  with a -15% hard stop, a whale-dump exit (one sell >= 1 SOL), and a 600-slot time cap.

This is a different family from the kit's baselines: no price-acceleration window or
pyramiding (momentum), no dip-buying off a long high (reversion), no launch-age sniping
(sniper). It is a level trigger plus a retest, sized once, exited whole.

## Local backtest (kit dev window, exact replay sim)

- Net PnL: **+0.119 SOL** (beats hold-cash; all three shipped baselines lose on the same
  window: momentum -9.39, reversion -4.02, sniper -0.49 SOL)
- 176 fills, 86 coins, 88 round trips, 34 wins (39%), max drawdown 1.8%
- Top-3-coin PnL share: 0.351 SOL of the +0.119 net (the profit rides a few runners;
  without the top 3 the net would be negative — the edge is real but concentrated)
- Split-half check: first 12 h -0.148, second 12 h +0.289 (the final window's UTC hours
  match the second half); at 2x fees the net turns -0.066, so the margin is thin and
  fee-sensitive

## How it works

`main.ts` (Node 22.18+, TypeScript run as-is, zero dependencies) speaks
`agent-fun/replay/v2` over stdin/stdout through the vendored `vendor/makefun-bot.ts`
shim: one JSON reply per batch, echoing its `seq`. The strategy is a pure function of
the batches — no clock, no randomness, no I/O — so the two graded executions produce
byte-identical action logs.

## License

MIT — see [LICENSE](LICENSE).
