import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

interface SymbolState {
  closes: number[];
  entryPrice: number | null;
  heldBatches: number;
  lastExitSeq: number | null;
}

const symbolStates = new Map<string, SymbolState>();

function symbolState(symbol: string): SymbolState {
  let s = symbolStates.get(symbol);
  if (s === undefined) {
    s = { closes: [], entryPrice: null, heldBatches: 0, lastExitSeq: null };
    symbolStates.set(symbol, s);
  }
  return s;
}

await runBars({
  onHello(state) {
    for (const s of state.hello.symbols) symbolState(s.symbol);
  },

  onBatch(state, batch) {
    for (const bar of batch.bars) {
      symbolState(bar.symbol).closes.push(Number(bar.c));
    }

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const s = symbolState(fill.symbol);
      if (fill.side === 'buy') {
        s.entryPrice = Number(fill.price);
        s.heldBatches = 0;
      } else {
        s.entryPrice = null;
        s.heldBatches = 0;
        s.lastExitSeq = batch.seq;
      }
    }

    if (state.warmingUp) return [];

    for (const s of symbolStates.values()) {
      if (s.entryPrice !== null) s.heldBatches++;
    }

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const symbolCount = BigInt(state.hello.symbols.length);

    for (const { symbol } of state.hello.symbols) {
      const s = symbolState(symbol);
      const position = state.positions.get(symbol);
      const qty = position?.qty ?? 0n;
      const closes = s.closes;
      if (closes.length === 0) continue;
      const latest = closes[closes.length - 1];

      if (qty > 0n) {
        if (s.entryPrice === null) continue;
        if (
          latest >= s.entryPrice * 1.06 ||
          latest <= s.entryPrice * 0.95 ||
          s.heldBatches >= 72
        ) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 100 });
        }
        continue;
      }

      if (s.lastExitSeq !== null && batch.seq - s.lastExitSeq < 12) continue;
      if (closes.length <= 24) continue;

      const previous = closes[closes.length - 25];
      if (!(latest <= previous * 0.96)) continue;

      let lowest = Infinity;
      for (let i = closes.length - 24; i < closes.length; i++) {
        if (closes[i] < lowest) lowest = closes[i];
      }
      if (!(latest > lowest * 1.01)) continue;

      let stake = state.equity / 20n;
      const weightCap = (state.equity * BigInt(state.hello.caps.max_weight_bps)) / 10_000n;
      const cashShare = state.cash / symbolCount;
      if (weightCap < stake) stake = weightCap;
      if (cashShare < stake) stake = cashShare;
      if (stake < minNotional) continue;

      orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: 100 });
    }

    return orders;
  },
});
