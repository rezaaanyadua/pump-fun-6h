// pump-fun-6h: short-window momentum paper-trading bot for the
// Pump.fun 6h Paper Sprint (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts` (Node 22 strips the types; no build,
// no install, no network, no secrets). The strategy lives in strategy.ts
// and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for
// byte under vendor/.
//
// Strategy in brief: enter only coins whose last 25 trades show fresh,
// broad, accelerating buy pressure; take a small fixed 0.03 SOL stake per
// coin; exit fast on an 8% stop-loss, a 25% take-profit, a 12% trailing
// stop once up 8%, a stale-timer, or a single big dump sell. A tiny probe
// fallback tops the run up to the 20-coin guardrail if momentum alone has
// not traded enough distinct coins by mid-window. See strategy.ts and
// README.md.

import { runBot } from './vendor/makefun-bot.ts';
import { createPumpBot, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createPumpBot(DEFAULT_PARAMS));
