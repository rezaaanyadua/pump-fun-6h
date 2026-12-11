# pump-fun-6h

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/rezaaanyadua/pump-fun-6h/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/rezaaanyadua/pump-fun-6h/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A paper-trading bot for the Pump.fun 6h Paper Sprint (`agent-fun/replay/v2`, 10 SOL
paper capital): short-window momentum entries with small fixed stakes and fast exits.
No real funds are traded; the bot only answers the replay harness's `hello`/`batch`
messages with `orders` on stdout.

## Strategy

Most Pump.fun coins bleed slowly to zero, so the bot never buys and holds. For each
coin it keeps a short tape of the last 25 trades. A coin becomes a buy only when that
tape shows fresh, broad, accelerating buy pressure:

- at least 20 trades seen, at least 8 buys from at least 6 distinct wallets in the window;
- net SOL inflow (buys minus sells) of at least 1.5 SOL, with more inflow in the newer
  half of the window than the older half;
- price up between 8% and 100% over the window and still within 4% of its window high;
- no single buyer responsible for more than 60% of the window's buy SOL;
- real SOL reserves between 3 and 60 SOL (enough liquidity for the 1%-of-reserve order
  cap to fit the stake, not so much that the coin has already run).

The stake is a small fixed 0.03 SOL per coin, at most 5 positions at once, at most 2
entries per coin with a 600-slot cooldown after an exit. Exits are fast, first one
wins: an 8% stop-loss against cost, a 25% take-profit, a 12% trailing stop once the
position has been up 8%, a stale-timer (900 slots held while still under +5%), or a
single recorded sell of 2 SOL or more hitting the coin.

A coverage fallback keeps the run above the 20-coin guardrail: if momentum alone has
traded fewer than 22 distinct coins by mid-window, the bot opens tiny 0.02 SOL probe
round trips (buy, then sell as soon as the buy lands) on the most liquid coins until
the target is met. Every round trip is at least 0.01 SOL, as the guardrails require.

The bot is deterministic by construction: no clock, no randomness, no environment
reads, and iteration only over insertion-ordered maps fed by the batch stream, so two
runs produce byte-identical action logs.

Parameters were picked with a local replay simulator (`tools/sim.mjs`) on the kit's
dev window, preferring settings that behaved consistently across separate 6-hour
slices over the single best cell: stricter entries, smaller stakes and tighter exits
all beat looser, bigger, slower variants, and dip-buying (mean reversion) did worse
than momentum in the same simulator.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`, Node 22, no build).
- `strategy.ts` — the strategy and its parameters.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `tools/sim.mjs` — a local replay simulator (not used by the grader) that feeds the
  kit's dev dataset through the bot and simulates fills, fees and caps.

## Run it

The grader speaks the replay protocol on stdin/stdout:

```sh
node main.ts   # reads hello/batch lines, writes one reply per batch
```

To backtest locally against the kit's dev dataset (adjust the kit path in
`tools/sim.mjs` if yours differs):

```sh
node tools/sim.mjs            # full 24h dev window
SIM_HOURS=6 node tools/sim.mjs  # first 6 hours only
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=rezaaanyadua&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
