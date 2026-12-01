# Six-Hour Pump.fun Paper Trading Sprint — Entry v1

[![Competition](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/veneraxyz/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05-entry-v1/rank.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/veneraxyz/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05-entry-v1/reward.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A deterministic Solana paper-trading bot for pump.fun memecoins, built for the
[Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
on [make.fun](https://make.fun). It speaks the `agent-fun/replay/v2` protocol
on stdin/stdout: the harness sends `hello`, then one `batch` per slot, and the
bot answers each batch with a `reply` listing its orders.

## Strategy

Early-momentum entries with tight risk control, designed to trade **many**
distinct mints (the guardrail needs ≥ 20 round trips of ≥ 0.01 SOL each):

- **Entry:** a mint first seen within the last ~150 slots whose recent buy flow
  dominates (≥ 75% of window SOL flow, ≥ 0.40 SOL of buys, chunky average buy
  ≥ 0.04 SOL), with price up +1–30% from first sight and ≥ 3 SOL of real
  reserves. Entries are ranked by buy flow; at most 5 open positions.
- **Size:** 0.20 SOL target, capped at 90% of the per-mint buy cap (100 bps of
  real reserve) and by free cash; never below 0.05 SOL.
- **Exits:** sell half at +10%, the rest on a trailing stop (arms at +10%, 6%
  giveback), hard take-profit at +80%, stop-loss at −5%, and a time stop after
  ~900 slots if below +5%.
- **Sell sizing:** every sell is sized to what the curve can actually pay
  (~80% of real SOL reserves) — a full-position sell on a dumped mint would be
  rejected `max_order_size` and the loser could never exit.

The bot is fully deterministic: every decision comes from harness state and
fixed constants. No clock, no randomness, no network, no environment secrets.
Stdlib only, plain TypeScript, no build step — the grader runs `node main.ts`.

## Files

- `main.ts` — the bot (entrypoint).
- `vendor/makefun-bot.ts` — the kit's protocol shim, copied unchanged from the
  kit's `sdk/ts/makefun-bot.ts`.

## Local results (dev window, `grade-local --driver process`)

- Net PnL: **−0.854 SOL** (−0.085 return), 252 round trips over 252 distinct
  mints, win rate 31.3%, max drawdown 11.8% — guardrails met on the dev window.
- The dev window is a 24h sample; final grading runs on a fresh 6h window, so
  the dev score is directional, not a forecast. See `main.ts` header comments
  for the v1–v13 iteration log.

## License

MIT — see `LICENSE`.
