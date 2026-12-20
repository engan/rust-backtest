import { onScopeDispose } from 'vue'
import { verifyHoldout } from './researchAPI'

export type HoldoutEvidence = {
  jobId: string
  trades: number
  pnl: number
  drawdown: number
  profitFactor: number
  sourceResearchJobId?: string
}

export type RiskResult = {
  simulations?: number
  source_trades?: number
  probability_of_loss?: number
  probability_of_ruin?: number
  net_profit?: { p05?: number }
  max_drawdown_percent?: { p95?: number }
}
export type RiskEnvelope = {
  job?: { id?: string }
  reproducibility?: {
    sourceResearchJobId?: string
    candidate?: unknown
    fixedCandidateScope?: string | null
    dataset?: { symbol?: string; timeframe?: string; endBeforeUtc?: string | null }
    initialCapital?: number
    holdoutEvidence?: HoldoutEvidence | null
    config?: unknown
    primarySource?: string
  }
  report?: { monte_carlo?: RiskResult }
}

type Verification<T> = {
  status: string
  holdoutEvidence: HoldoutEvidence
  referenceStatus: string
  incumbentPnl?: number
  incumbentTrades?: number
  riskStatus: string
  monteCarloReport?: RiskEnvelope
  researchReports?: T[]
  nextStatus: string
  nextPeriod?: T
  dataset?: { symbol: string; timeframe: string; endBeforeUtc?: string | null }
  fingerprint?: { bars: number; firstTimestamp: number; lastTimestamp: number }
}

export function useLatestRequest() {
  let generation = 0
  onScopeDispose(() => { generation++ })
  return () => {
    const current = ++generation
    return () => generation === current
  }
}

// Object order is not part of candidate identity. Never ignore missing or extra keys.
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
  return Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([key, value]) =>
    Object.prototype.hasOwnProperty.call(b, key) && sameData(value, (b as Record<string, unknown>)[key]))
}

export const probability = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && value <= 1

export async function verifyEvidence<T = never>(context: NonNullable<RiskEnvelope['reproducibility']> & {
  monteCarloJobId?: string; nextPeriodJobId?: string; comparisonMethod?: string; researchJobIds?: string[]
}): Promise<Verification<T> | null> {
  const h = context.holdoutEvidence
  if (!h?.jobId || !context.sourceResearchJobId || !context.candidate || context.fixedCandidateScope !== 'research_period'
    || !context.dataset?.symbol || !context.dataset.timeframe || !Number.isFinite(context.initialCapital)
    || !(context.initialCapital! > 0) || (h.sourceResearchJobId != null && h.sourceResearchJobId !== context.sourceResearchJobId)
    || (context.primarySource != null && context.primarySource !== 'walk_forward_oos')) return null
  try {
    const result = await verifyHoldout<Verification<T>>(context)
    const canonical = result?.holdoutEvidence
    if (result?.status !== 'verified' || canonical?.jobId !== h.jobId || !Number.isSafeInteger(canonical.trades)
      || canonical.trades < 0 || canonical.drawdown < 0 || ![canonical.pnl, canonical.drawdown, canonical.profitFactor].every(Number.isFinite)) return null
    if (result.riskStatus !== 'verified' || !context.monteCarloJobId
      || result.monteCarloReport?.job?.id !== context.monteCarloJobId
      || result.monteCarloReport?.reproducibility?.sourceResearchJobId !== context.sourceResearchJobId
      || !sameData(result.monteCarloReport?.reproducibility?.candidate, context.candidate)
      || result.monteCarloReport?.reproducibility?.holdoutEvidence?.jobId !== h.jobId) {
      return { ...result, monteCarloReport: undefined }
    }
    return result
  } catch {
    return null // Missing archive, old server or offline. Never use a cached verification flag.
  }
}
