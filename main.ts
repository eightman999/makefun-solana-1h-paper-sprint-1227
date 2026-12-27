// Strategy for agent-fun/bars-replay/v1.
//
// The exit thresholds deliberately compare the latest close with the actual entry fill price
// remembered from batch.fills, not with a price inferred from the position cost. An order is
// decided on one bar but filled at the next bar's open, with slippage and price impact, so the
// decision-time close is not the execution price. batch.fills is the authoritative record of
// that execution price, and fill.price uses the same per-unit price scale as the bar closes.
// state.positions cost is instead the position's total quote-unit cost, fees included: it is
// neither a per-unit price nor a pure measure of the market move since entry. Reconstructing a
// comparable price from it would require quantity and unit-scale conversion (with rounding) and
// would fold transaction fees into thresholds that are meant to measure market movement.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

interface SymbolState {
  closePrices: number[];
  entryFillPrice: number | null;
  batchesHeld: number;
  lastExitBatchSeq: number | null;
}

const symbolStates = new Map<string, SymbolState>();

function getSymbolState(symbol: string): SymbolState {
  let symbolState = symbolStates.get(symbol);
  if (symbolState === undefined) {
    symbolState = { closePrices: [], entryFillPrice: null, batchesHeld: 0, lastExitBatchSeq: null };
    symbolStates.set(symbol, symbolState);
  }
  return symbolState;
}

function shouldExitPosition(latestClose: number, entryFillPrice: number, batchesHeld: number): boolean {
  return (
    latestClose >= entryFillPrice * 1.06 ||
    latestClose <= entryFillPrice * 0.95 ||
    batchesHeld >= 72
  );
}

await runBars({
  onHello(state) {
    for (const s of state.hello.symbols) getSymbolState(s.symbol);
  },

  onBatch(state, batch) {
    for (const bar of batch.bars) {
      getSymbolState(bar.symbol).closePrices.push(Number(bar.c));
    }

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const symbolState = getSymbolState(fill.symbol);
      if (fill.side === 'buy') {
        symbolState.entryFillPrice = Number(fill.price);
        symbolState.batchesHeld = 0;
      } else {
        symbolState.entryFillPrice = null;
        symbolState.batchesHeld = 0;
        symbolState.lastExitBatchSeq = batch.seq;
      }
    }

    if (state.warmingUp) return [];

    for (const symbolState of symbolStates.values()) {
      if (symbolState.entryFillPrice !== null) symbolState.batchesHeld++;
    }

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const symbolCount = BigInt(state.hello.symbols.length);

    for (const { symbol } of state.hello.symbols) {
      const symbolState = getSymbolState(symbol);
      const position = state.positions.get(symbol);
      const qty = position?.qty ?? 0n;
      const closePrices = symbolState.closePrices;
      if (closePrices.length === 0) continue;
      const latestClose = closePrices[closePrices.length - 1];

      if (qty > 0n) {
        const entryFillPrice = symbolState.entryFillPrice;
        if (entryFillPrice === null) continue;
        if (shouldExitPosition(latestClose, entryFillPrice, symbolState.batchesHeld)) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 100 });
        }
        continue;
      }

      if (symbolState.lastExitBatchSeq !== null && batch.seq - symbolState.lastExitBatchSeq < 12) continue;
      if (closePrices.length <= 24) continue;

      const previousClose = closePrices[closePrices.length - 25];
      if (!(latestClose <= previousClose * 0.96)) continue;

      let lowestClose = Infinity;
      for (let i = closePrices.length - 24; i < closePrices.length; i++) {
        if (closePrices[i] < lowestClose) lowestClose = closePrices[i];
      }
      if (!(latestClose > lowestClose * 1.01)) continue;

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
