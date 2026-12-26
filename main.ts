// Quiet Accumulation — Pump.fun 6H paper-trading bot.
// Bounty: u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899
//
// Rather than chasing a launch candle or buying the first dip,
// this bot looks for a coin that has lived through its opening
// minutes without going vertical: 10 to 60 minutes of slots old,
// 3 to 40 SOL of real reserve, at least ten distinct buyers, buy
// flow making up at least 55% of volume, and price still between
// 0.8x and 2x its first trade. That profile reads as steady
// accumulation rather than a spike.
//
// Each entry stakes 0.04 SOL, clipped by the per-batch size cap,
// and a coin is entered at most once ever. Positions exit on
// +90% take profit, a -35% stop, a trailing fade once a +50%
// peak slips by a quarter, or after roughly 80 minutes — a quiet
// coin that stays quiet that long is really just furniture.
//
// Every decision derives from the feed alone — no clock, no randomness.
import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const STAKE = (LAMPORTS_PER_SOL * 4n) / 100n;  // 0.04 SOL per entry
const MIN_BUY = (LAMPORTS_PER_SOL * 25n) / 1000n;
const BUY_SLIPPAGE_BPS = 2_000;
const SELL_SLIPPAGE_BPS = 5_000;

type Coin = {
  born: number; firstPrice: number; lastPrice: number;
  buyers: Set<string>; buySol: number; sellSol: number;
  trades: number; lastSlot: number;
};

const coins = new Map<string, Coin>();
const enteredAt = new Map<string, number>();
const peakRatio = new Map<string, number>();
const exiting = new Set<string>();
const traded = new Set<string>();

function blankCoin(slot: number): Coin {
  return {
    born: slot, firstPrice: 0, lastPrice: 0, buyers: new Set(),
    buySol: 0, sellSol: 0, trades: 0, lastSlot: slot,
  };
}

await runBot({
  onBatch(state, batch) {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) coins.set(e.mint, blankCoin(e.slot));
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (!coin) {
          coin = blankCoin(e.slot);
          coins.set(e.mint, coin);
        }
        const token = Number(e.virtual_token_reserves);
        const price = token > 0 ? Number(e.virtual_quote_reserves) / token : 0;
        if (coin.firstPrice === 0 && price > 0) coin.firstPrice = price;
        if (price > 0) coin.lastPrice = price;
        coin.trades += 1;
        coin.lastSlot = e.slot;
        const sol = Number(e.quote_amount) / 1e9;
        if (e.is_buy) { coin.buySol += sol; coin.buyers.add(e.user); }
        else { coin.sellSol += sol; }
      }
    }
    if (batch.seq % 500 === 0) {
      for (const [mint, coin] of coins) {
        if (batch.slot - coin.lastSlot > 12_000 && !state.positions.has(mint)) {
          coins.delete(mint);
        }
      }
    }

    const orders: OrderInput[] = [];
    const capOrders = state.hello.caps.max_orders_per_batch;

    // Handle exits first: profit target, stop, trailing fade, time.
    for (const [mint, holding] of state.positions) {
      if (exiting.has(mint) || orders.length >= capOrders) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || holding.token_amount === 0n) continue;
      const spot = Number(holding.token_amount) *
        (Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves));
      const ratio = holding.cost_lamports > 0n
        ? spot / Number(holding.cost_lamports) : 1;
      const peak = Math.max(peakRatio.get(mint) ?? ratio, ratio);
      peakRatio.set(mint, peak);
      const heldSlots = batch.slot - (enteredAt.get(mint) ?? batch.slot);
      const shouldExit =
        ratio >= 1.9 ||                        // take profit, +90%
        ratio <= 0.65 ||                       // stop loss, -35%
        (peak >= 1.5 && ratio <= peak * 0.75) || // trailing fade
        heldSlots > 12_000;                    // roughly 80 minutes
      if (shouldExit) {
        orders.push({
          side: 'sell', mint, token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        exiting.add(mint);
      }
    }
    for (const mint of [...exiting]) {
      if (!state.positions.has(mint)) { exiting.delete(mint); peakRatio.delete(mint); }
    }

    // Then entries: rank quiet-accumulation candidates by buy flow
    // and buyer breadth, docking coins already near the 2x ceiling.
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    if (slots > 0 && orders.length < capOrders) {
      const candidates: { mint: string; score: number }[] = [];
      for (const [mint, coin] of coins) {
        if (traded.has(mint) || state.positions.has(mint)) continue;
        const age = batch.slot - coin.born;
        if (age < 1_500 || age > 9_000) continue;
        if (coin.trades < 15 || coin.buyers.size < 10) continue;
        if (coin.firstPrice === 0 || coin.lastPrice === 0) continue;
        const move = coin.lastPrice / coin.firstPrice;
        if (move < 0.8 || move > 2) continue;
        const flow = coin.buySol + coin.sellSol;
        const buyShare = flow > 0 ? coin.buySol / flow : 0;
        if (buyShare < 0.55) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / 1e9;
        if (reserveSol < 3 || reserveSol > 40) continue;
        if (state.maxBuyLamports(mint) < MIN_BUY) continue;
        candidates.push({
          mint,
          score: buyShare + Math.min(coin.buyers.size, 60) / 200 - move / 10,
        });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const { mint } of candidates) {
        if (slots <= 0 || orders.length >= capOrders) break;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < STAKE ? cap : STAKE;
        if (amount < MIN_BUY || free < amount + tx) continue;
        orders.push({
          side: 'buy', mint, quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        traded.add(mint);
        enteredAt.set(mint, batch.slot);
        free -= amount + tx;
        slots -= 1;
      }
    }
    return orders;
  },
});
