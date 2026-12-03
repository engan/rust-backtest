import { parse } from 'csv-parse/browser/esm/sync'
import type { TradeEvent } from '../types/common_strategy_types'
import { tradeSignalLabels } from './tradeSignals'

type Order = 'Entry' | 'Exit'
interface ExportEvent {
  id: number
  order: Order
  direction: string
  time: string
  signal: string
  price: number
  size: number
  pnl?: number
}
interface DifferenceRow { field: string; tv: string; rust: string; differs: boolean }
interface Difference { id: number; order: Order; rows: DifferenceRow[] }
export interface TradeComparison { checked: number; first?: Difference }

const key = (id: number, order: string) => id + ':' + order

export function readTradingViewCsv(csv: string): ExportEvent[] {
  const delimiter = csv.split(/\r?\n/, 1)[0]?.includes(';') ? ';' : ','
  const records: string[][] = parse(csv, { delimiter, bom: true, trim: true, skip_empty_lines: true })
  const headers = records.shift()?.map(h => h.toLowerCase()) ?? []
  const column = (name: RegExp, label: string, required = true) => {
    const index = headers.findIndex(h => name.test(h))
    if (required && index < 0) throw new Error('Missing column "' + label + '". Choose the English TradingView List of trades CSV.')
    return index
  }
  const idCol = column(/^trade (?:number|#)$/, 'Trade number')
  const typeCol = column(/^type$/, 'Type')
  const timeCol = column(/^date (?:and|&) time$/, 'Date and time')
  const signalCol = column(/^signal$/, 'Signal')
  const priceCol = column(/^price(?:\s|$)/, 'Price')
  const sizeCol = column(/^(?:size|position size) \(qty\)$/, 'Size (qty)')
  const pnlCol = column(/^net (?:pnl|p&l)(?:\s+[a-z0-9]+)?$/, 'Net PnL', false)
  const events: ExportEvent[] = []
  const seen = new Set<string>()
  records.forEach((cells, index) => {
    const fail = (field: string): never => { throw new Error('Invalid ' + field + ' on CSV row ' + (index + 2) + '.') }
    const numberAt = (col: number) => {
      let value = (cells[col] ?? '').replace('−', '-')
      if (delimiter === ';') value = value.replace(',', '.')
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(Number(value))) return fail(headers[col] ?? 'number')
      return Number(value)
    }
    const id = numberAt(idCol)
    if (!Number.isSafeInteger(id) || id < 1) fail('trade number')
    const type = /^(Entry|Exit) (long|short)$/i.exec(cells[typeCol] ?? '')
    if (!type) return fail('trade type')
    const order: Order = type[1]!.toLowerCase() === 'entry' ? 'Entry' : 'Exit'
    const signal = cells[signalCol]?.trim()
    if (!signal) return fail('signal')
    if (seen.has(key(id, order))) throw new Error('Duplicate ' + order + ' for trade #' + id + '.')
    seen.add(key(id, order))
    // TradingView marks an open position to market with a synthetic exit row.
    if (order === 'Exit' && signal.toLowerCase() === 'open') return
    const time = (cells[timeCol] ?? '').replace('T', ' ')
    const iso = time.replace(' ', 'T') + (time.length === 16 ? ':00Z' : 'Z')
    const ms = Date.parse(iso)
    if (!/^\d{4}-\d\d-\d\d \d\d:\d\d(?::\d\d)?$/.test(time) || !Number.isFinite(ms) ||
        new Date(ms).toISOString().slice(0, time.length).replace('T', ' ') !== time) fail('date and time')
    events.push({ id, order, direction: type[2]!.toLowerCase(), time, signal, price: numberAt(priceCol), size: numberAt(sizeCol),
      pnl: order === 'Exit' && pnlCol >= 0 ? numberAt(pnlCol) : undefined })
  })
  if (!events.length) throw new Error('The CSV contains no entries or closed exits.')
  return events
}

export function compareTradingViewTrades(exported: ExportEvent[], trades: TradeEvent[], timeZone: string): TradeComparison {
  const clock = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
  const tvRows = new Map(exported.map(e => [key(e.id, e.order), e]))
  const rustRows = new Map(trades.map(e => [key(e.trade_id, e.event_type), e]))
  const ids = new Set([...exported.map(e => e.id), ...trades.map(e => e.trade_id)])
  const signal = tradeSignalLabels(trades)
  let checked = 0
  for (const id of [...ids].sort((a, b) => a - b)) {
    for (const order of ['Entry', 'Exit'] as const) {
      const tv = tvRows.get(key(id, order))
      const rust = rustRows.get(key(id, order))
      if (!tv && !rust) continue
      const rows: DifferenceRow[] = []
      const field = (name: string, a?: string | number, b?: string | number, tolerance = 0) => {
        const numeric = typeof a === 'number' && typeof b === 'number'
        const equal = numeric ? Math.abs(a - b) <= tolerance + Number.EPSILON * Math.max(1, Math.abs(a), Math.abs(b)) * 16 : a === b
        const display = (value?: string | number) => {
          if (typeof value !== 'number') return value ?? '—'
          return name === 'Net P&L' ? value.toFixed(2) : String(Number(value.toPrecision(15)))
        }
        rows.push({ field: name, tv: display(a), rust: display(b), differs: !equal })
      }
      field('Direction', tv?.direction, rust?.direction)
      field('Date and time', tv?.time, rust && clock.format(rust.timestamp).slice(0, tv?.time.length ?? 19))
      field('Signal', tv?.signal, rust && signal(rust))
      field('Price', tv?.price, rust?.price)
      field('Size (qty)', tv?.size, rust?.quantity)
      if (tv?.pnl !== undefined) field('Net P&L', tv.pnl, rust?.pnl, 0.005)
      if (rows.some(row => row.differs)) return { checked, first: { id, order, rows } }
      checked++
    }
  }
  return { checked }
}
