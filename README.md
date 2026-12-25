# Young-Coin Flow Scalper — Pump.fun 6H Paper Trading

[![make.fun bounty](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/Richat1801/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280-entry/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/Richat1801/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280-entry/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the [make.fun](https://make.fun) Clean
Pump.fun 6H Paper Trading Benchmark. It speaks the `agent-fun/replay/v2`
protocol directly: one `hello` line in, one `batch` line per slot in, one
reply line with `orders` out per batch. Node 22 standard library only, no
network, no randomness, no clock.

## Strategy

Most fresh pump.fun coins die, so entries are deliberately narrow. The bot
only buys a very young coin (under ~800 slots old) that is already proving
broad demand:

- real SOL reserve between 1.5 and 6 SOL,
- at least 8 trades from at least 6 distinct buyers, at most 2 sells so far,
- recent flow (750-slot window) at least 82% buy-dominated with at least
  0.6 SOL net inflow,
- price no more than +150% above its first trade.

Ticket size is the harness cap (1% of the coin's real reserve, floored at
0.03 SOL), so each position is small and the result comes from many quick
round trips across distinct coins. Candidates in a batch are ranked by net
flow relative to reserve, buy share, and buyer count.

Exits are fast: take profit at +12%, stop loss at -20%, a trailing stop
(arms at +20% peak, exits on an 8% drop from peak), an outflow exit when
recent flow turns sell-dominated, a stale exit after 300 slots if the
position is not working, a dead-coin exit when trading stops, and a hard
hold cap. A pace-aware loosening widens the entry filters when the
distinct-coin count falls behind the pace needed for the 20-coin guardrail.

Parameters were tuned on the kit's published dev window across eight
6-hour slices with a local bonding-curve simulator, then verified by
replaying the dev events through the bot itself (net PnL roughly
+0.05 / -0.04 / +0.07 / +0.02 SOL on four sampled 6-hour windows, 23-26
distinct coins each). Past dev performance does not guarantee the final
window.

## Run

```sh
node main.ts
```

The harness feeds `hello` / `batch` / `done` JSON lines on stdin and reads
one reply line per batch from stdout.

## License

MIT — see [LICENSE](LICENSE).
