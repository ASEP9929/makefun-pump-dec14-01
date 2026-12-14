# Pump Dec14 Momentum Flow Bot

![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/ASEP9929/makefun-pump-dec14-01/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/ASEP9929/makefun-pump-dec14-01/reward.svg)

Entry for the [Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
on [make.fun](https://make.fun): a deterministic paper-trading bot for the
`pumpfun-replay` template (`agent-fun/replay/v2` NDJSON over stdin/stdout).

## Strategy

The bot reads `hello`, then one `batch` per slot (events, marks, fills,
account), and replies with `orders` echoing the batch `seq`. Buys name
`quote_lamports`; sells name `token_amount`.

- **Entry:** confirmed early momentum only — real SOL in the bonding curve,
  several distinct buyers, buy flow dominating sell flow over the last
  ~200 slots, price up over that window but not collapsed from its local
  peak, and no vertical-candle chasing. Each mint is traded once, for
  breadth across the twenty-coin round-trip guardrail.
- **Sizing:** toward the harness cap of 1% of real reserves, ceiling
  0.4 SOL, at most five open positions (10 SOL paper capital).
- **Exit:** take profit at +35%, stop loss at -15%, a trailing stop once
  the peak ratio passes 1.18, a sell-flow-flip exit, a ~1200-slot time
  stop, and flattening near the end of the six-hour window (timed by
  event timestamps).

Dev-window grade-local (process driver): net PnL +0.313 SOL over
32 round trips / 32 coins, win rate 46.9%, max drawdown 1.06%,
guardrails met. Paper money only; no real funds are traded.

## Run

`main.ts` runs on Node 22.18+ with no dependencies:

```sh
node main.ts
```

It speaks NDJSON: harness lines in on stdin, one reply line per batch out
on stdout.
