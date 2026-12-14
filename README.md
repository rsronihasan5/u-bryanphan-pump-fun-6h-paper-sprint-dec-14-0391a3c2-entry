# Wake-Up Sniper — Pump.fun 6H Paper Sprint

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rsronihasan5/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-entry/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rsronihasan5/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-entry/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for the make.fun
[Pump.fun 6H Paper Sprint](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
(`agent-fun/replay/v2` protocol, 10 SOL paper capital, no real funds).

## Strategy

An event study on the dev window showed crowd momentum is toxic — coins keep
falling after a busy run-up — while **wake-up** coins keep rising: a coin
observed quiet for 550+ slots (almost no trades, essentially no sells), deep
below its peak or with a large real SOL reserve, that suddenly takes at least
1 SOL of net buying within 25 slots.

- Tickets are sized to the 1%-of-real-reserve order cap; positions pyramid
  only into strength, up to 0.8 SOL per coin, at most 4 main positions.
- Exits: +70% take-profit, −12% stop-loss, trailing stop (activate +12%,
  give back 12%), flow reversal, stall, or 1500-slot max hold.
- Small filler round trips on liquid coins guarantee the ≥20-coin guardrail
  with margin even in a quiet window.
- An equity drawdown guard shrinks tickets after losses.

`main.ts` is stdlib-only (Node readline), reads `hello`/`batch`/`done`
messages on stdin and replies with one `orders` message per batch. It is
fully deterministic: the same input produces byte-identical replies.
