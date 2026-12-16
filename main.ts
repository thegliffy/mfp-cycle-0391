// Coyote Cycle: buy every coin the moment its size cap reaches a countable 0.01 SOL, then actively
// exit so the five position slots keep turning over. The dev window holds ~1200 coins and 765 of
// them pass 1 SOL of real reserve, so the binding constraint is not supply — it is max_open_positions
// (5) and how fast a stuck position frees its slot. A round trip only counts toward the 20-coin
// guardrail when its buy paid at least 0.01 SOL, so entries wait for the cap to reach that, not the
// 0.005 SOL a fresher curve offers.
//
//   - Entry, on a coin's first batch where state.maxBuyLamports (1% of its real SOL reserve) is at
//     least MIN_BUY (0.01 SOL): buy min(STAKE, cap). A fresh curve holds no real SOL, so the decision
//     waits for trades; a coin whose curve completes before its cap gets there is dropped.
//   - Exit, the whole holding, when its mark value reaches TP (1.5x cost) or falls to SL (0.8x cost).
//     The SL is deliberately tight: most coins that get any traction first dip to ~0.8x, so cutting
//     there frees the slot for the next coin instead of parking capital in a position that will not
//     move. A sell the market refuses is re-decided on the next batch while the position is still in.
//   - Slots and cash: exits are sent before entries (their proceeds fund later replies, never this
//     one); held coins plus buys in flight stay under max_open_positions; the reply stays within
//     max_orders_per_batch; cash less what in-flight orders take covers each buy plus the tx fee.
//   - Slippage left wide open (MAX_SLIPPAGE_BPS = 10_000): the slice is small against the reserve, so
//     a trade is never refused for the price moving in the latency.
//
// Deterministic: no randomness, no clock, no network — pure batch replay of shipped data.
import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n;      // 0.05 SOL per coin
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n;   // 0.01 SOL — a round trip only counts at/above this
const MAX_SLIPPAGE_BPS = 10_000;
const TP_NUM = 3n, TP_DEN = 2n;   // sell at >= 1.5x cost
const SL_NUM = 4n, SL_DEN = 5n;   // cut at <= 0.8x cost

const candidates = new Set<string>();

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: (SellInput | BuyInput)[] = [];
    let slots = caps.max_orders_per_batch;

    // 1) Exits first: free positions and cash before new buys.
    for (const [mint, hold] of state.positions) {
      if (slots <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.virtual_token_reserves <= 0n) continue;
      const exiting = [...state.pending.values()].some((p) => p.order.mint === mint);
      if (exiting) continue;
      // value = tokens * vq / vt  (lamports, floor)
      const value = (hold.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
      if (value * TP_DEN >= hold.cost_lamports * TP_NUM || value * SL_DEN <= hold.cost_lamports * SL_NUM) {
        orders.push({ side: 'sell', mint, token_amount: hold.token_amount.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        slots -= 1;
      }
    }

    // 2) Entries: coins whose cap has reached a countable 0.01 SOL, minus coins we already exited.
    const exited = new Set<string>();
    let free = state.freeCashLamports();
    let open = caps.max_open_positions - state.committedPositionCount();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') candidates.add(e.mint);
      if (!candidates.has(e.mint)) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) {
        candidates.delete(e.mint);
        continue;
      }
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      candidates.delete(e.mint);
      if (exited.has(e.mint)) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (slots <= 0 || open <= 0 || free < amount + tx) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      free -= amount + tx;
      open -= 1;
      slots -= 1;
    }
    return orders;
  },
});
