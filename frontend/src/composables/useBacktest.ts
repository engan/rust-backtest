import { fetchBinanceKlines, type Kline } from '@/services/binanceAPI';
import type { BacktestResult, BacktestConfig } from '@/types/common_strategy_types';
import type { EmaVwapParams, SmaParams } from '@/types/common_strategy_types';
import type { RoundingFlags } from '@/types/common_strategy_types'
import wasmUrl from '@/rust/pkg/rust_backtest_proprietary_bg.wasm?url'


type WasmModule = typeof import('@/rust/pkg/rust_backtest_proprietary');
let wasm: WasmModule | undefined;

/* ------------------------------------------------------------------ */
/* 1)  getWasm  – laster & cacher wasm-modulen                        */
/* ------------------------------------------------------------------ */
const getWasm = async (): Promise<WasmModule> => {
  if (!wasm) {
    // NB: identisk sti som i type-aliaset, men .js i runtime-importen
    const mod = await import('@/rust/pkg/rust_backtest_proprietary.js');

    // Let Vite track the binary as an asset. Production gets a content hash,
    // and the dev server invalidates the URL after each WASM rebuild.
    await mod.default({ module_or_path: wasmUrl });

    wasm = mod;            // legg i cache
  }
  return wasm!;
};

type Market = { symbol: string; interval: string; limit: number; endTimeExclusive?: number }
type Options<T> = Market & { initialCapital: number; config: BacktestConfig; params: T; priceToTick: boolean }
const rounding = (priceToTick: boolean): RoundingFlags => ({
  price_to_tick: priceToTick, quantity_step: false, sl_tp_tick: false,
})

async function simulate(market: Market, execute: (wasm: WasmModule, bars: Kline[]) => BacktestResult) {
  const wasm = await getWasm()
  const bars = await fetchBinanceKlines(market.symbol, market.interval, market.limit, market.endTimeExclusive)
  if (!bars.length) throw new Error('No klines returned from API.')
  return {
    result: execute(wasm, bars),
    candleRange: { count: bars.length, firstOpenMs: bars[0]!.timestamp, lastOpenMs: bars[bars.length - 1]!.timestamp },
  }
}

export function useBacktest() {
  return {
    runSmaCrossoverBacktest: (opt: Options<SmaParams>) => simulate(opt, (wasm, bars) =>
      wasm.run_sma_crossover_backtest(bars, opt.config, opt.initialCapital, opt.params, rounding(opt.priceToTick))),
    runEmaVwapBacktest: (opt: Options<EmaVwapParams>) => simulate(opt, (wasm, bars) =>
      wasm.run_ema_vwap_backtest(bars, opt.config, opt.initialCapital, opt.params, rounding(opt.priceToTick))),
  }
}
