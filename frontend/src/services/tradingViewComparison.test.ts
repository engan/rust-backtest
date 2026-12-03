import { describe, expect, it } from 'vitest'
import type { TradeEvent } from '../types/common_strategy_types'
import { compareTradingViewTrades, readTradingViewCsv } from './tradingViewComparison'

const header = 'Trade number,Type,Date and time,Signal,Price USDT,Size (qty),Net PnL USDT'
const entry = '1,Entry long,2026-03-28 10:00,Buy Std,98,2,3.99'
const exit = '1,Exit long,2026-03-29 11:00,Buy Close Opposite,100,2,3.99'
const trades: TradeEvent[] = [
  { trade_id: 1, bar_index: 0, event_type: 'Entry', direction: 'long', timestamp: Date.parse('2026-03-28T09:00Z'), signal: 'Std', price: 98, quantity: 2 },
  { trade_id: 1, bar_index: 24, event_type: 'Exit', direction: 'long', timestamp: Date.parse('2026-03-29T09:00Z'), signal: 'Reversal', price: 100, quantity: 2, pnl: 3.994 },
]
const read = (...lines: string[]) => readTradingViewCsv([header, ...lines].join('\r\n'))

describe('TradingView List of trades comparison', () => {
  it('compares entries before exits, handles daylight saving and currency rounding', () => {
    const exported = read(exit, entry)
    expect(compareTradingViewTrades(exported, trades, 'Europe/Oslo')).toEqual({ checked: 2 })
    expect(compareTradingViewTrades(exported, trades, 'UTC').first?.rows.filter(row => row.differs).map(row => row.field)).toEqual(['Date and time'])
  })

  it('reports the first changed exit and both fills', () => {
    const result = compareTradingViewTrades(read(exit.replace('100,', '101,'), entry), trades, 'Europe/Oslo')
    expect(result).toMatchObject({ checked: 1, first: { id: 1, order: 'Exit' } })
    expect(result.first?.rows.filter(row => row.differs)).toEqual([{ field: 'Price', tv: '101', rust: '100', differs: true }])
  })

  it('detects a missing order on either side, including an open position', () => {
    expect(compareTradingViewTrades(read(entry), trades, 'Europe/Oslo').first?.rows[0]?.tv).toBe('—')
    expect(compareTradingViewTrades(read(exit, entry), trades.slice(0, 1), 'Europe/Oslo').first?.rows[0]?.rust).toBe('—')
    expect(compareTradingViewTrades(read(exit.replace('Buy Close Opposite', 'Open'), entry), trades.slice(0, 1), 'Europe/Oslo')).toEqual({ checked: 1 })
  })

  it('uses the incoming order label for a true reversal', () => {
    const shortEntry = { ...trades[1]!, trade_id: 2, event_type: 'Entry', direction: 'short' as const }
    const exported = read(entry, exit.replace('Buy Close Opposite', 'Sell Reversal'), '2,Entry short,2026-03-29 11:00,Sell Reversal,100,2,0')
    expect(compareTradingViewTrades(exported, [...trades, shortEntry], 'Europe/Oslo')).toEqual({ checked: 3 })
  })

  it('accepts BOM, quoted fields, semicolons and decimal commas', () => {
    const exported = readTradingViewCsv('\uFEFF' + header.replaceAll(',', ';') + '\r\n1;Entry long;2026-03-28 10:00;"Buy Std";98,5;2;0')
    expect(exported[0]?.price).toBe(98.5)
  })

  it('rejects duplicate events, invalid timestamps, missing quantities and unrelated reports', () => {
    expect(() => read(entry, entry)).toThrow('Duplicate')
    expect(() => read(entry.replace('03-28', '02-30'))).toThrow('date and time')
    expect(() => read(entry.replace(',2,', ',,'))).toThrow('size')
    expect(() => readTradingViewCsv('Market,Result\nSOLUSDT,42')).toThrow('Trade number')
  })
})
