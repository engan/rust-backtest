import type { TradeEvent } from '../types/common_strategy_types'

const TITLE: Record<string, string> = {
  // Entry
  std: 'Std',
  flclose: 'FL Close',
  flhighlow: 'FL High/Low',
  flatr: 'FL ATR',
  // Exit
  slriskbased: 'SL Risk-Based',
  slfixed: 'SL Fixed %',
  sltrailing: 'SL Trailing %',
  slcombined: 'SL Combined',
  tp: 'TP',
  maxdrawdownclose: 'Maximum drawdown Close',
  maxconsecutivelossesclose: 'Consecutive losses Close',
  dmiweaktrendclose: 'DMI Weak Trend Close',
  drawdownandlossesclose: 'Maximum drawdown + consecutive losses Close',
  nonpositiveequityclose: 'Non-positive equity Close',
  adxwarmupclose: 'ADX warm-up Close',
  adxrecoveryclose: 'ADX recovery Close',
  // Entry/Exit
  reversal: 'Reversal',
  closeopposite: 'Close Opposite',
  margincall: 'Margin Call',
}

function normSignal(ev: TradeEvent): string {
  return String(ev.signal ?? '')
    .replace(/^(Buy|Sell)\s*/i, '') // fjern "Buy"/"Sell" prefiks fra ev.signal
    .replace(/[_\s-]/g, '')
    .toLowerCase()
}

// TradingView prefixes an order comment with the strategy order id (Buy/Sell),
// which is also the direction of the open trade for close orders.
function orderSide(ev: TradeEvent): 'Buy' | 'Sell' {
  return ev.direction === 'long' ? 'Buy' : 'Sell'
}

function label(ev: TradeEvent): string {
  const side = orderSide(ev)
  const key = normSignal(ev)

  if (key === 'margincall') return 'Margin Call'
  // Rust uses Reversal internally for an opposite-cross close. Pine reports
  // that same exit using the strategy.close comment "Buy/Sell Close Opposite".
  if (ev.event_type === 'Exit' && (key === 'reversal' || key === 'closeopposite')) return `${side} Close Opposite`

  const reason = TITLE[key] ?? ''
  if (key.endsWith('close') && key !== 'flclose') return reason || side
  return reason ? `${side} ${reason}` : side
}

export function tradeSignalLabels(events: TradeEvent[]) {
  const entries = new Map(events.filter(e => e.event_type === 'Entry').map(e => [e.trade_id, e]))
  return (event: TradeEvent) => {
    const key = normSignal(event)
    if (event.event_type === 'Exit' && ['reversal', 'flatr', 'flclose', 'flhighlow'].includes(key)) {
      const next = entries.get(event.trade_id + 1)
      if (next && next.timestamp === event.timestamp && next.direction !== event.direction && normSignal(next) === key) return label(next)
    }
    return label(event)
  }
}
