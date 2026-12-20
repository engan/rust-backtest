<script setup lang="ts">
import { computed, onActivated, onMounted, reactive, ref, watch } from 'vue'
import { probability, sameData, useLatestRequest, verifyEvidence, type RiskEnvelope } from '@/services/researchEvidence'
import { useRouter } from 'vue-router'
import FieldTooltip from '@/components/FieldTooltip.vue'
import { saveBacktestHandoff, consumeResearchHandoff } from '@/services/researchHandoff'
import { AUTO_REFINEMENT, AUTO_STOP_METHODS, closedCandleCutoff, assessAutoFamily, autoMethodLabel, createAutoFamilyGrids, rankAutoFamilies, type AutoFamilyEvidence, type AutoStopMethod } from '@/services/autoResearch'
import { createResearchAxes, includesCurrentValue, toggleResearchChoice, type ResearchAxis, type ValueResearchAxis } from '@/services/researchAxes'
import { numericAxisCount, numericAxisValues } from '@/services/researchGrid'
import { fetchBinanceKlines, fetchSymbolFilters } from '@/services/binanceAPI'
import {
  createResearchJob,
  createMonteCarloJob,
  downloadResearchReport,
  getResearchReport,
  researchServerHealth,
  unwrapResearchReport,
  waitForResearchJob,
  type ResearchJobSnapshot,
} from '@/services/researchAPI'

type CandidateRow = {
  rank: number
  candidateIndex: number
  label: string
  netProfit: number
  drawdown: number
  profitFactor: number
  eligible: boolean
  fullDatasetTrades: number
  selectedWindows: number
  selectedOosPnl: number
  selectedClosedOosPnl?: number
  selectedOosTrades: number
  parameters: Record<string, unknown>
}

type OptimizationReport = {
  calibration?: { start_timestamp: number; end_timestamp: number; bars: number; training_summary: { net_profit?: number; total_trades?: number } }
  incumbent?: { parameters: { strategy: string; params: Record<string, unknown> }; compounded_out_of_sample_net_profit: number; total_validation_trades: number; profitable_windows: number; worst_validation_drawdown_percent: number; compounded_close_drawdown_percent?: number; windows?: Array<{ pnl_total: number }> }

  final_selection?: {
    confirmation?: { finalists: number; discovery_bars: number; period_returns_percent: number[] }
    seed_candidate_index?: number
    selected_parameters?: { params?: Record<string, unknown> } & Record<string, unknown>
    summary?: { net_profit?: number; max_drawdown_percent?: number; profit_factor?: number; total_trades?: number }
    neighborhood?: { evaluated: number; accepted: number; profitable: number; median_net_profit: number }
    evaluated_candidates?: number
  }
  optimization?: {
    evaluations?: Array<{
      candidate_index?: number
      parameters?: { params?: Record<string, unknown> } & Record<string, unknown>
      rejection_reasons?: string[]
      summary?: {
        net_profit?: number
        max_drawdown_percent?: number
        profit_factor?: number
        total_trades?: number
      }
    }>
  }
  walk_forward?: {
    total_validation_trades?: number
    compounded_out_of_sample_net_profit?: number
    profitable_windows?: number
    compounded_close_drawdown_percent?: number
    worst_validation_drawdown_percent?: number
    windows?: Array<{
      window_index?: number
      training_start?: number
      training_end_exclusive?: number
      validation_start?: number
      validation_end_exclusive?: number
      selected_candidate_index?: number
      refined_candidates_evaluated?: number
      was_refined?: boolean
      selected_parameters?: { params?: Record<string, unknown> }
      training_summary?: { pnl_total?: number; total_trades?: number }
      validation_summary?: { pnl_total?: number; total_trades?: number; max_drawdown_percent?: number }
      validation_closed_trade_pnls?: number[]
    }>
  }
}

type ResearchEnvelope = {
  job?: { id?: string; createdAt?: string }
  reproducibility?: {
    dataset?: { symbol?: string; timeframe?: string; endBeforeUtc?: string | null; requestedBars?: number }
    evaluatedCandidates?: number
    fingerprint?: { bars?: number; lastTimestamp?: number }
    parameterGrid?: {
      base?: { strategy?: string; params?: Record<string, unknown> }
      axes?: Array<{ parameter?: string; values?: unknown[] }>
      max_candidates?: number
    }
    config?: {
      tick_size?: number
      step_size?: number
      commission_percent?: number
      slippage_ticks?: number
      enforce_margin?: boolean
      margin_long_percent?: number
      margin_short_percent?: number
    }
    initialCapital?: number
    flags?: { price_to_tick?: boolean }
    plan?: {
      optimization?: { min_trades?: number; max_drawdown_percent?: number; min_profit_factor?: number }
      walk_forward_optimization?: { min_trades?: number }
      walk_forward?: { training_bars?: number; validation_bars?: number; step_bars?: number; anchored_training?: boolean }
      refinement?: { top_seeds?: number; max_refined_candidates?: number }
    }
  }
  report?: OptimizationReport
}

const router = useRouter()
const reportInput = ref<HTMLInputElement | null>(null)
const reportLabel = ref('Not run')
const reportMessage = ref('')
const selectedRank = ref(1)
const activeJob = ref<ResearchJobSnapshot | null>(null)
const activeReport = ref<ResearchEnvelope | null>(null)
const isRunning = ref(false)
type AutoHoldout = { sourceResearchJobId: string; incumbentPnl?: number; incumbentTrades?: number; method: AutoStopMethod; trades: number; pnl: number; drawdown: number; profitFactor: number; jobId: string }
type AutoMonte = { sourceResearchJobId: string; jobId: string; sourceTrades: number; p05: number; lossProbability: number; p95Drawdown: number }
const autoHoldout = ref<AutoHoldout | null>(null)
const autoMonte = ref<AutoMonte | null>(null)
type NextCalibration = ResearchEnvelope & { sourceResearchJobId: string }
const nextPeriod = ref<NextCalibration | null>(null)
const parameterDetails = computed(() => {
  const parameters = recommendedAutoSelection.value?.selected_parameters?.params
    ?? selectedCandidateRow.value?.parameters?.params
  return Object.entries((parameters ?? {}) as Record<string, unknown>)
})
const dateLabel = (value: number) => new Date(value).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
const assessedEnvelope = computed(() => (recommendedAutoFamily.value ?? rankedAutoFamilies.value[0])?.envelope)
const openCandidateInBacktest = (source: 'existing' | 'candidate' | 'latest' = 'candidate') => {
  const envelope = source === 'existing' ? assessedEnvelope.value : source === 'latest' ? nextPeriod.value : activeReport.value
  const candidate = source === 'existing' ? envelope?.report?.incumbent?.parameters
    : source === 'latest' ? envelope?.report?.final_selection?.selected_parameters
    : recommendedAutoSelection.value?.selected_parameters ?? selectedCandidateRow.value?.parameters
  const definition = envelope?.reproducibility
  if (!candidate?.params || !definition?.dataset || !definition.config) return
  saveBacktestHandoff({
    source,
    strategy: candidate.strategy === 'sma_crossover' ? 'smaCross' : 'emaVwap',
    parameters: candidate.params as Record<string, unknown>,
    market: { symbol: definition.dataset.symbol ?? setup.symbol, timeframe: definition.dataset.timeframe ?? setup.timeframe,
      dataLimit: definition.fingerprint?.bars ?? definition.dataset.requestedBars ?? setup.dataset,
      endBeforeUtc: definition.dataset.endBeforeUtc?.replace(/Z$/, '') || (definition.fingerprint?.lastTimestamp != null
        ? new Date(definition.fingerprint.lastTimestamp + 1000).toISOString().slice(0, 19) : null) },
    execution: { initialCapital: definition.initialCapital ?? execution.initialCapital,
      commissionPercent: definition.config.commission_percent ?? 0, slippageTicks: definition.config.slippage_ticks ?? 0,
      tickSize: definition.config.tick_size, stepSize: definition.config.step_size,
      priceToTick: definition.flags?.price_to_tick ?? false, quoteCurrency: 'USDT',
      marginEnforcementEnabled: definition.config.enforce_margin ?? false,
      marginLongPercent: definition.config.margin_long_percent ?? 100, marginShortPercent: definition.config.margin_short_percent ?? 100 },
  })
  void router.push('/')
}

const autoWorkflowStage = ref('Ready')
const baseSettingsSource = ref('Optimize defaults')
const researchMode = ref<'automatic' | 'manual'>('automatic')
type AutoFamilyRun = { method: AutoStopMethod; candidateCount: number; status: 'queued' | 'running' | 'completed' | 'insufficient' | 'failed'; evidence?: AutoFamilyEvidence; envelope?: ResearchEnvelope; error?: string }
const autoFamilies = ref<AutoFamilyRun[]>([])
const selectedAutoMethod = ref<AutoStopMethod | null>(null)
const rankedAutoFamilies = computed(() => {
  const completed = autoFamilies.value.filter((family): family is AutoFamilyRun & { evidence: AutoFamilyEvidence } => Boolean(family.evidence))
  return rankAutoFamilies(completed.map((family) => family.evidence))
    .map((evidence) => completed.find((family) => family.method === evidence.method)!)
})
const compareWithIncumbent = (family: AutoFamilyRun) => {
  const report = family.envelope?.report
  const baseline = report?.incumbent
  const walk = report?.walk_forward
  const windows = walk?.windows ?? []
  const pnl = walk?.compounded_out_of_sample_net_profit
  if (pnl == null || !report?.calibration || !report.final_selection?.confirmation ||
      report.final_selection.selected_parameters?.params?.sl_tp_method !== family.method ||
      family.evidence?.oosPnl !== pnl || family.evidence.compoundedCloseDrawdown !== walk?.compounded_close_drawdown_percent ||
      !family.envelope?.job?.id || !baseline?.windows || windows.length < 2 || windows.length !== baseline.windows.length ||
      ![pnl, walk?.compounded_close_drawdown_percent, walk?.worst_validation_drawdown_percent,
        walk?.total_validation_trades, walk?.profitable_windows, baseline.compounded_out_of_sample_net_profit,
        baseline.compounded_close_drawdown_percent, baseline.worst_validation_drawdown_percent,
        baseline.total_validation_trades, baseline.profitable_windows].every(Number.isFinite)) return null
  let wins = 0
  for (const [i, window] of windows.entries()) {
    const selected = window.validation_summary?.pnl_total
    const existing = baseline.windows[i]?.pnl_total
    if (selected == null || existing == null || !Number.isFinite(selected) || !Number.isFinite(existing)) return null
    if (selected > existing) wins++
  }
  const higherPnl = pnl > baseline.compounded_out_of_sample_net_profit
  const majorityWins = wins > windows.length / 2
  return { baseline, total: windows.length, wins, higherPnl, majorityWins }
}
const recommendedAutoFamily = computed(() => rankedAutoFamilies.value.find(family => {
  if (!family.evidence.eligible) return false
  const comparison = compareWithIncumbent(family)
  return comparison?.higherPnl && comparison.majorityWins
}) ?? null)
const outcome = computed(() => {
  if (isRunning.value) return { title: 'Research in progress', detail: 'The final assessment appears after the independent checks. Intermediate rankings are not a recommendation.' }
  if (!autoFamilies.value.length) return null
  const insufficient = (detail: string) => ({ title: 'Insufficient evidence', detail })
  const keep = (detail: string) => ({ title: 'Keep existing setup', detail })
  if (historicalComparison.value) return insufficient('Historical comparison. The saved follow-up results cannot be verified for the current challenger. Run a new comparison before approving a replacement.')
  if (autoFamilies.value.length !== AUTO_STOP_METHODS.length || autoFamilies.value.some(f => f.status !== 'completed' && f.status !== 'insufficient')) return insufficient('The comparison is incomplete. See the individual method results below.')
  const leader = recommendedAutoFamily.value
  if (!leader) {
    const first = rankedAutoFamilies.value[0]
    const paired = first && compareWithIncumbent(first)
    const minTrades = autoMarket.value?.assessmentMinimumTrades ?? first?.envelope?.reproducibility?.plan?.optimization?.min_trades ?? validation.minimumTrades
    const maxDrawdown = autoMarket.value?.assessmentMaxDrawdown ?? validation.maximumDrawdown
    if (paired && rankedAutoFamilies.value.length === AUTO_STOP_METHODS.length &&
        paired.baseline.compounded_close_drawdown_percent != null &&
        Math.max(paired.baseline.compounded_close_drawdown_percent, paired.baseline.worst_validation_drawdown_percent) <= maxDrawdown &&
        paired.baseline.total_validation_trades >= minTrades && paired.baseline.compounded_out_of_sample_net_profit > 0 &&
        paired.total >= 2 && paired.baseline.profitable_windows >= Math.ceil(paired.total / 2) &&
        rankedAutoFamilies.value.every(f => {
          const comparison = compareWithIncumbent(f)
          return comparison && f.evidence.oosTrades >= minTrades && !comparison.majorityWins && !comparison.higherPnl
        })) {
      return keep(`The existing setup earned ${number(paired.baseline.compounded_out_of_sample_net_profit)} USDT across ${paired.total} validation windows with ${number(paired.baseline.compounded_close_drawdown_percent, 1)}% combined drawdown. ${autoMethodLabel(first.method)}, the highest-ranked challenger, earned ${number(first.evidence.oosPnl)} USDT and beat it in ${paired.wins}/${paired.total} windows. All four challengers had enough trades to compare.`)
    }
    return insufficient(first
      ? 'No challenger qualified. The walk-forward evidence is incomplete or gives a mixed comparison with the existing setup.'
      : 'No method produced enough training evidence. See the individual results below.')
  }
  const paired = compareWithIncumbent(leader)
  if (!paired) return insufficient('Run a new comparison with continuous drawdown and complete matching validation periods.')
  const { baseline, wins, total } = paired
  const comparison = `${autoMethodLabel(leader.method)} beat the existing setup in ${wins}/${total} windows. Walk-forward P&L was ${number(leader.evidence.oosPnl)} versus ${number(baseline.compounded_out_of_sample_net_profit)} USDT. Drawdown on the combined equity curve was ${number(leader.evidence.compoundedCloseDrawdown!, 1)}%.`
  const h = autoHoldout.value
  if (!h || h.incumbentPnl == null || ![h.incumbentPnl, h.incumbentTrades, h.pnl, h.trades, h.drawdown].every(Number.isFinite)) return insufficient(`${comparison} The final comparison is missing.`)
  if (h.pnl <= 0 || h.pnl <= h.incumbentPnl || h.drawdown > (autoMarket.value?.assessmentMaxDrawdown ?? validation.maximumDrawdown)) return keep(`${comparison} Final-period P&L was ${number(h.pnl)} versus ${number(h.incumbentPnl)} USDT, with ${number(h.drawdown, 1)}% drawdown.`)
  if (h.trades < 30 || !autoMonte.value || ![autoMonte.value.lossProbability, autoMonte.value.p95Drawdown].every(Number.isFinite)) return insufficient(`${comparison} The final period has ${h.trades} closed trades. The assessment requires 30 and a completed Monte Carlo stress test.`)
  if (autoMonte.value.lossProbability >= 0.5 || autoMonte.value.p95Drawdown > (autoMarket.value?.assessmentMaxDrawdown ?? validation.maximumDrawdown)) return keep(`${comparison} Simulated loss frequency was ${number(autoMonte.value.lossProbability * 100, 1)}%, with ${number(autoMonte.value.p95Drawdown, 1)}% drawdown at the 95th percentile.`)
  return { title: 'New setup performed better within your risk limits', detail: `${comparison} Final-period P&L was ${number(h.pnl)} versus ${number(h.incumbentPnl)} USDT. This verdict applies to the tested setup.` }
})
const autoCandidateTotal = computed(() => {
  try { return createAutoFamilyGrids(setup.strategy, baseParams.value, setup.searchBudget).reduce((sum, family) => sum + family.candidateCount, 0) }
  catch { return 0 }
})

const setup = reactive({
  strategy: 'EMA / VWAP',
  symbol: 'SOLUSDT',
  timeframe: '1h',
  dataset: 15095,
  endBefore: '',
  maxCandidates: 100000,
  searchBudget: 20000,
})

const autoMarket = ref<(typeof setup & { actualHistory?: string; assessmentMaxDrawdown?: number; assessmentMinimumTrades?: number }) | null>(null)
const comparisonSchema = 'rust-backtest-auto-comparison-v3'
type AutoComparison = {
  schemaVersion: string; selectedMethod?: AutoStopMethod | null; market?: typeof autoMarket.value
  families: AutoFamilyRun[]; holdout?: AutoHoldout | null; monteCarlo?: AutoMonte | null
  nextPeriod?: NextCalibration | null; verdictLabel?: string; verdictMessage?: string
}
const historicalComparison = ref<AutoComparison | null>(null)

const execution = reactive({
  initialCapital: 10000,
  commissionPercent: 0.05,
  slippageTicks: 2,
  enforceMargin: false,
  marginLongPercent: 100,
  marginShortPercent: 100,
  priceToTick: false,
})

const validation = reactive({
  method: 'Rolling walk-forward',
  trainDays: 180,
  validateDays: 60,
  stepDays: 60,
  minimumTrades: 30,
  trainingMinimumTrades: 5,
  maximumDrawdown: 25,
  minimumProfitFactor: 1,
})

const axisHelp: Record<string, string> = {
  ema_length: 'EMA lengths to test. The imported Backtest value is always in the suggested range.',
  ema_source: 'Choose which EMA price sources to test, including HLC3.',
  vwap_anchor_period: 'Choose VWAP reset periods to compare.',
  vwap_source: 'Choose VWAP price sources to compare.',
  fashionably_late_mode: 'Choose which Fashionably Late entry modes to compare.',
  trailing_sl_percent: 'Trailing stop percentages for the selected SL/TP method.',
  static_tp_percent: 'Take-profit percentages paired with the trailing or combined stop.',
  dmi_threshold: 'The highest ADX pause value must not exceed the lowest ADX resume value.',
  adx_resume_threshold: 'ADX must reach this value before entries can resume. Keep it at or above every tested pause value.',
}

const axes = reactive<ResearchAxis[]>([])
const replaceAxes = () => axes.splice(0, axes.length, ...createResearchAxes(setup.strategy, baseParams.value))
const stopMethod = computed({
  get: () => String(baseParams.value.sl_tp_method ?? 'TrailingPercent'),
  set: (method: string) => {
    baseParams.value = { ...baseParams.value, sl_tp_method: method }
    baseSettingsSource.value = 'Edited in Optimize'
    replaceAxes()
    candidates.value = []
    activeReport.value = null
    reportLabel.value = 'Not run'
    autoFamilies.value = []
    selectedAutoMethod.value = null
    sessionStorage.removeItem('auto-research-comparison')
  },
})
const changeAxisChoice = (axis: ValueResearchAxis, choice: string, event: Event) => {
  toggleResearchChoice(axis, choice, (event.target as HTMLInputElement).checked)
}
const candidates = ref<CandidateRow[]>([])
const selectedCandidateRow = computed(() => candidates.value.find((candidate) => candidate.rank === selectedRank.value))
const recommendedAutoSelection = computed(() => researchMode.value === 'automatic' && selectedRank.value === 0
  ? activeReport.value?.report?.final_selection : null)
const walkForwardClosedPnl = computed(() => {
  const windows = activeReport.value?.report?.walk_forward?.windows
  if (!windows?.length || windows.some((window) => !Array.isArray(window.validation_closed_trade_pnls))) return null
  return windows.flatMap((window) => window.validation_closed_trade_pnls ?? []).reduce((sum, pnl) => sum + pnl, 0)
})
const singleCandidateSearch = computed(() => {
  const axes = activeReport.value?.reproducibility?.parameterGrid?.axes
  return Array.isArray(axes) && axes.reduce((count, axis) => count * (axis.values?.length ?? 0), 1) === 1
})

watch(
  () => setup.strategy,
  (strategy) => {
    baseParams.value = defaultParamsForStrategy(strategy)
    replaceAxes()
    baseSettingsSource.value = 'Optimize defaults'
    candidates.value = []
    activeReport.value = null
    reportLabel.value = 'Not run'
    autoFamilies.value = []
    selectedAutoMethod.value = null
    sessionStorage.removeItem('auto-research-comparison')
  },
  { flush: 'sync' },
)

const axisCount = (axis: ResearchAxis): number => {
  if (!axis.enabled) return 1
  if (axis.type === 'values') return axis.values.length
  return numericAxisCount(axis.min, axis.max, axis.step)
}

const candidateCount = computed(() =>
  axes.reduce((total, axis) => total * axisCount(axis), 1),
)
const enabledAxesCount = computed(() => axes.filter((axis) => axis.enabled).length)
const excludedCurrentAxes = computed(() => axes.filter((axis) => !includesCurrentValue(axis)).map((axis) => axis.label))
const invalidWholeNumberAxis = computed(() => axes.find((axis) => axis.enabled && axis.type === 'numeric'
  && axis.wholeNumbers && (![axis.min, axis.max, axis.step].every(Number.isSafeInteger))))

const estimatedSeconds = computed(() => Math.max(1, Math.ceil(candidateCount.value / 125)))

const candidatePoints = computed(() => {
  if (!candidates.value.length) return []
  const final = researchMode.value === 'automatic' ? activeReport.value?.report?.final_selection : null
  const refined = final?.summary && final.selected_parameters
    ? [{ rank: 0, label: `Refined current setup: ${describeParameters(final.selected_parameters.params ?? {})}`,
        netProfit: final.summary.net_profit ?? 0, drawdown: final.summary.max_drawdown_percent ?? 0, eligible: true }]
    : []
  const plotted = [...candidates.value, ...refined]
  const maxDrawdown = Math.max(...plotted.map((candidate) => candidate.drawdown), 1)
  const profits = plotted.map((candidate) => candidate.netProfit)
  const minProfit = Math.min(...profits)
  const maxProfit = Math.max(...profits)
  const profitRange = Math.max(maxProfit - minProfit, 1)
  return plotted.map((candidate) => ({
    ...candidate,
    x: 55 + (candidate.drawdown / maxDrawdown) * 480,
    y: 215 - ((candidate.netProfit - minProfit) / profitRange) * 190,
  }))
})

const number = (value: number, digits = 0) =>
  new Intl.NumberFormat('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value)

const selectCandidate = (rank: number) => {
  selectedRank.value = rank
  cacheSelectedCandidate()
}

const describeParameters = (parameters: Record<string, unknown>): string => {
  const signal = 'fast_period' in parameters
    ? `SMA ${parameters.fast_period}/${parameters.slow_period}`
    : `EMA ${parameters.ema_length}, ${parameters.ema_source} · VWAP ${parameters.vwap_anchor_period}/${parameters.vwap_source}`
  const method = parameters.sl_tp_method
  const exit = method === 'RiskBased'
    ? `ATR×${parameters.atr_mult_rb} · R/R ${parameters.reward_mult_rb}`
    : method === 'FixedPercent'
      ? `Fixed SL ${parameters.fixed_sl_perc}% · TP ${parameters.fixed_tp_perc}%`
      : method === 'Combined'
        ? `Combined ${parameters.fixed_sl_perc}%/${parameters.trailing_sl_perc}% · TP ${parameters.fixed_tp_for_trailing_perc}%`
        : `Trailing SL ${parameters.trailing_sl_perc}% · TP ${parameters.fixed_tp_for_trailing_perc}%`
  return `${signal} · FL ${parameters.fashionably_late_mode}${parameters.fashionably_late_mode === 'Atr' ? ` ${parameters.atr_threshold_fl}` : ''} · ${exit} · ADX ${parameters.enable_dmi_filter ? `${parameters.dmi_threshold}/${parameters.adx_resume_threshold}` : 'Off'}`
}

const applyReport = (value: unknown, label: string) => {
  const envelope = value as ResearchEnvelope
  const report = unwrapResearchReport<OptimizationReport>(value)
  const evaluations = report.optimization?.evaluations
  if (!Array.isArray(evaluations) || evaluations.length === 0) {
    throw new Error('The file does not contain optimization.evaluations.')
  }
  const definition = envelope.reproducibility
  if (definition) {
    setup.strategy = definition.parameterGrid?.base?.strategy === 'sma_crossover'
      ? 'SMA Crossover' : 'EMA / VWAP'
  }
  const windows = report.walk_forward?.windows ?? []
  candidates.value = evaluations.slice(0, 10).map((evaluation, index) => {
    const parameters = evaluation.parameters?.params ?? {}
    const candidateIndex = evaluation.candidate_index ?? index
    const selectedWindows = windows.filter((window) => window.selected_candidate_index === candidateIndex)
    return {
      rank: index + 1,
      candidateIndex,
      label: describeParameters(parameters),
      netProfit: evaluation.summary?.net_profit ?? 0,
      drawdown: evaluation.summary?.max_drawdown_percent ?? 0,
      profitFactor: evaluation.summary?.profit_factor ?? 0,
      eligible: (evaluation.rejection_reasons?.length ?? 0) === 0,
      fullDatasetTrades: evaluation.summary?.total_trades ?? 0,
      selectedWindows: selectedWindows.length,
      selectedOosPnl: selectedWindows.reduce((sum, window) => sum + (window.validation_summary?.pnl_total ?? 0), 0),
      selectedClosedOosPnl: selectedWindows.every((window) => Array.isArray(window.validation_closed_trade_pnls))
        ? selectedWindows.flatMap((window) => window.validation_closed_trade_pnls ?? []).reduce((sum, pnl) => sum + pnl, 0)
        : undefined,
      selectedOosTrades: selectedWindows.reduce((sum, window) => sum + (window.validation_summary?.total_trades ?? 0), 0),
      parameters: evaluation.parameters ?? {},
    }
  })
  selectedRank.value = candidates.value.find((candidate) => candidate.eligible)?.rank ?? 1
  activeReport.value = 'report' in envelope ? envelope : ({ report } as ResearchEnvelope)
  if (definition) {
    if (researchMode.value === 'automatic' && autoMarket.value) Object.assign(setup, autoMarket.value)
    else {
    setup.symbol = definition.dataset?.symbol ?? setup.symbol
    setup.timeframe = definition.dataset?.timeframe ?? setup.timeframe
    setup.endBefore = definition.dataset?.endBeforeUtc?.replace(/Z$/, '') ?? ''
    setup.dataset = definition.dataset?.requestedBars ?? definition.fingerprint?.bars ?? setup.dataset
    }
    // A family report records its own per-job cap. Keep the user's overall
    // four-family safety limit when inspecting one automatic result.
    if (researchMode.value === 'manual') {
      setup.maxCandidates = definition.parameterGrid?.max_candidates ?? setup.maxCandidates
    }
    baseParams.value = definition.parameterGrid?.base?.params
      ? { ...(report.incumbent?.parameters.params ?? definition.parameterGrid.base.params) }
      : defaultParamsForStrategy(setup.strategy)
    replaceAxes()
    baseSettingsSource.value = label
    execution.initialCapital = definition.initialCapital ?? execution.initialCapital
    execution.commissionPercent = definition.config?.commission_percent ?? execution.commissionPercent
    execution.slippageTicks = definition.config?.slippage_ticks ?? execution.slippageTicks
    execution.enforceMargin = definition.config?.enforce_margin ?? execution.enforceMargin
    execution.marginLongPercent = definition.config?.margin_long_percent ?? execution.marginLongPercent
    execution.marginShortPercent = definition.config?.margin_short_percent ?? execution.marginShortPercent
    execution.priceToTick = definition.flags?.price_to_tick ?? execution.priceToTick
    const gridAxes = definition.parameterGrid?.axes ?? []
    for (const axis of axes) {
      const saved = gridAxes.find((candidate) => candidate.parameter === axis.id)
      axis.enabled = Boolean(saved)
      if (!saved?.values?.length) continue
      if (axis.type === 'values') {
        axis.values = saved.values.map(String)
      } else {
        const values = saved.values.map(Number).filter(Number.isFinite)
        if (values.length) {
          axis.min = Math.min(...values)
          axis.max = Math.max(...values)
          axis.step = values.length > 1 ? values[1] - values[0] : axis.step
        }
      }
    }
    const optimization = definition.plan?.optimization
    validation.minimumTrades = optimization?.min_trades ?? validation.minimumTrades
    validation.trainingMinimumTrades = definition.plan?.walk_forward_optimization?.min_trades ?? validation.trainingMinimumTrades
    validation.maximumDrawdown = optimization?.max_drawdown_percent ?? validation.maximumDrawdown
    validation.minimumProfitFactor = optimization?.min_profit_factor ?? validation.minimumProfitFactor
    const walkForward = definition.plan?.walk_forward
    const barsPerDay = 1440 / intervalMinutes.value
    if (walkForward) {
      validation.trainDays = Math.round((walkForward.training_bars ?? 0) / barsPerDay)
      validation.validateDays = Math.round((walkForward.validation_bars ?? 0) / barsPerDay)
      validation.stepDays = Math.round((walkForward.step_bars ?? 0) / barsPerDay)
      validation.method = walkForward.anchored_training ? 'Anchored walk-forward' : 'Rolling walk-forward'
    }
  }
  activeJob.value = envelope.job?.id
    ? {
        id: envelope.job.id,
        kind: 'optimization',
        status: 'completed',
        stage: 'complete',
        completed: definition?.evaluatedCandidates ?? evaluations.length,
        total: definition?.evaluatedCandidates ?? evaluations.length,
        percent: 100,
        message: 'Loaded saved research report',
        createdAt: envelope.job.createdAt ?? '',
        reportUrl: null,
        error: null,
      }
    : activeJob.value
  reportLabel.value = label
  cacheSelectedCandidate()
}

const cacheSelectedCandidate = () => {
  const selected = candidates.value.find((candidate) => candidate.rank === selectedRank.value)
  const refined = researchMode.value === 'automatic' && selectedRank.value === 0
    ? activeReport.value?.report?.final_selection
    : null
  if ((!selected && !refined?.selected_parameters) || !activeReport.value) return
  const parameters = refined?.selected_parameters ?? selected!.parameters
  const market = researchMode.value === 'automatic' ? autoMarket.value : null
  const dataset = activeReport.value.reproducibility?.dataset
  const endBefore = market?.endBefore ?? dataset?.endBeforeUtc ?? setup.endBefore
  const description = refined?.selected_parameters
    ? describeParameters(refined.selected_parameters.params ?? {})
    : selected!.label
  sessionStorage.setItem(
    'selected-research-candidate',
    JSON.stringify({
      sourceResearchJobId: activeReport.value.job?.id,
      candidate: parameters,
      description,
      strategy: setup.strategy,
      fixedCandidateScope: researchMode.value === 'automatic' ? 'research_period' : 'full_dataset',
      dataset: { symbol: dataset?.symbol ?? setup.symbol, timeframe: dataset?.timeframe ?? setup.timeframe,
        endBeforeUtc: endBefore || null },
      initialCapital: activeReport.value.reproducibility?.initialCapital ?? execution.initialCapital,
      evidencePreview: {
        fullDatasetTrades: refined?.summary?.total_trades ?? selected?.fullDatasetTrades ?? 0,
        outOfSampleTrades: activeReport.value.report?.walk_forward?.total_validation_trades ?? 0,
        walkForwardWindows: activeReport.value.report?.walk_forward?.windows?.length ?? 0,
        selectedWindows: selected?.selectedWindows ?? 0,
      },
      holdoutEvidence: researchMode.value === 'automatic' && selectedRank.value === 0 && autoHoldout.value &&
        selectedAutoMethod.value === autoHoldout.value.method && activeReport.value.job?.id === autoHoldout.value.sourceResearchJobId
        ? autoHoldout.value : null,
    }),
  )
}

const cacheResearchReport = (value: unknown) => {
  const envelope = value as ResearchEnvelope
  const report = unwrapResearchReport<OptimizationReport>(value)
  const compactEnvelope: ResearchEnvelope = {
    ...envelope,
    report: {
      final_selection: report.final_selection,
      calibration: report.calibration,
      incumbent: report.incumbent,
      optimization: {
        ...report.optimization,
        evaluations: report.optimization?.evaluations?.slice(0, 10),
      },
      walk_forward: report.walk_forward
        ? {
            total_validation_trades: report.walk_forward.total_validation_trades,
            compounded_out_of_sample_net_profit: report.walk_forward.compounded_out_of_sample_net_profit,
            profitable_windows: report.walk_forward.profitable_windows,
            windows: report.walk_forward.windows?.map((window) => ({
              window_index: window.window_index,
              training_start: window.training_start,
              training_end_exclusive: window.training_end_exclusive,
              validation_start: window.validation_start,
              validation_end_exclusive: window.validation_end_exclusive,
              selected_candidate_index: window.selected_candidate_index,
              refined_candidates_evaluated: window.refined_candidates_evaluated,
              was_refined: window.was_refined,
              selected_parameters: window.selected_parameters,
              training_summary: window.training_summary,
              validation_summary: window.validation_summary,
              validation_closed_trade_pnls: window.validation_closed_trade_pnls,
            })),
          }
        : undefined,
    },
  }
  const serialized = JSON.stringify(compactEnvelope)
  try {
    sessionStorage.setItem('research-report', serialized)
  } catch {
    sessionStorage.removeItem('research-report')
    try {
      sessionStorage.setItem('research-report', serialized)
    } catch {
      // The native report remains available for export and on disk even if browser caching is unavailable.
    }
  }
}

const compactEnvelope = <T extends ResearchEnvelope>(envelope: T) => ({
  ...envelope,
  report: { ...envelope.report, optimization: { ...envelope.report?.optimization,
    evaluations: envelope.report?.optimization?.evaluations?.slice(0, 10) } },
})

const comparisonBundle = (compact: boolean): AutoComparison => historicalComparison.value ?? ({
  schemaVersion: comparisonSchema, selectedMethod: selectedAutoMethod.value, market: autoMarket.value,
  holdout: autoHoldout.value, monteCarlo: autoMonte.value,
  nextPeriod: compact && nextPeriod.value ? compactEnvelope(nextPeriod.value) : nextPeriod.value,
  verdictLabel: reportLabel.value, verdictMessage: reportMessage.value,
  families: compact ? autoFamilies.value.map(family => ({
    ...family, envelope: family.envelope && compactEnvelope(family.envelope),
  })) : autoFamilies.value,
})

const cacheAutoComparison = () => {
  try {
    sessionStorage.setItem('auto-research-comparison', JSON.stringify(originalComparison.value ?? comparisonBundle(true)))
  } catch {
    sessionStorage.removeItem('auto-research-comparison')
  }
}

const showAutoFamily = (method: AutoStopMethod) => {
  const family = autoFamilies.value.find((row) => row.method === method)
  if (!family?.envelope) return
  selectedAutoMethod.value = method
  applyReport(family.envelope, `${autoMethodLabel(method)} report`)
  if (family.envelope.report?.final_selection?.selected_parameters) {
    selectedRank.value = 0
    cacheSelectedCandidate()
  }
  cacheResearchReport(family.envelope)
  cacheAutoComparison()
}

const beginRequest = useLatestRequest()

// A Backtest handoff can supersede a job while Rust is still computing.
// Only the current request may advance to another stage or publish results.
async function receiveJob<T extends { job?: { id?: string } } = ResearchEnvelope>(
  job: ResearchJobSnapshot, current: () => boolean, progress?: (job: ResearchJobSnapshot) => void,
): Promise<T | null> {
  if (!current()) return null
  activeJob.value = job
  await waitForResearchJob(job.id, update => {
    if (!current()) return
    activeJob.value = update
    progress?.(update)
  })
  if (!current()) return null
  const report = await getResearchReport<T>(job.id)
  if (!current()) return null
  if (report?.job?.id !== job.id) throw new Error('The response belongs to a different research job.')
  return report
}

const automaticSimulation = {
  simulations: 100000, seed: 42, sampling: { mode: 'block_bootstrap', block_size: 5 },
  skip_probability: 0.15, pnl_jitter_fraction: 0.2,
  max_additional_cost_per_trade: 0.05, ruin_equity_percent_of_initial: 50,
} as const
const verifiedMonte = ref<RiskEnvelope | null>(null)
const archiveNotice = ref('')
const originalComparison = ref<AutoComparison | null>(null)

const riskSummary = (report: RiskEnvelope | undefined, jobId: string, sourceResearchJobId: string, count: number): AutoMonte | null => {
  const risk = report?.report?.monte_carlo
  if (report?.job?.id !== jobId || !risk || !Number.isSafeInteger(count) || count < 30 || risk.source_trades !== count
    || !probability(risk.probability_of_loss) || !Number.isFinite(risk.net_profit?.p05)
    || !Number.isFinite(risk.max_drawdown_percent?.p95) || risk.max_drawdown_percent!.p95! < 0) return null
  return { jobId, sourceResearchJobId, sourceTrades: count, p05: risk.net_profit!.p05!,
    lossProbability: risk.probability_of_loss, p95Drawdown: risk.max_drawdown_percent!.p95! }
}

// The file supplies job IDs. Rebuild the OOS ranking from the archived family reports,
// then apply exactly the same incumbent comparison used by a live run.
const restoreAutoComparison = async (value: unknown, current: () => boolean): Promise<boolean> => {
  const bundle = value as AutoComparison
  if (!['rust-backtest-auto-comparison-v1', 'rust-backtest-auto-comparison-v2', comparisonSchema].includes(bundle?.schemaVersion) || !Array.isArray(bundle.families)) return false
  const restored = bundle.families.filter(family => AUTO_STOP_METHODS.includes(family.method))
  const h = bundle.holdout
  const source = restored.find(f => f.envelope?.job?.id === h?.sourceResearchJobId && f.method === h?.method)?.envelope
  const hasFollowUp = !!(h || bundle.monteCarlo || bundle.nextPeriod)
  const market = bundle.market
  const completed = restored.filter(f => f.status === 'completed')
  const ids = completed.map(f => f.envelope?.job?.id ?? '')
  const verified = bundle.schemaVersion === comparisonSchema && h && source && market && ids.every(Boolean)
    && restored.length === AUTO_STOP_METHODS.length && new Set(restored.map(f => f.method)).size === AUTO_STOP_METHODS.length
    ? await verifyEvidence<ResearchEnvelope>({
        sourceResearchJobId: h.sourceResearchJobId, candidate: source.report?.final_selection?.selected_parameters,
        dataset: { symbol: market.symbol, timeframe: market.timeframe }, initialCapital: source.reproducibility?.initialCapital,
        fixedCandidateScope: 'research_period', holdoutEvidence: h, comparisonMethod: h.method,
        researchJobIds: ids, monteCarloJobId: bundle.monteCarlo?.sourceResearchJobId === h.sourceResearchJobId ? bundle.monteCarlo.jobId : undefined,
        nextPeriodJobId: bundle.nextPeriod?.sourceResearchJobId === h.sourceResearchJobId ? bundle.nextPeriod.job?.id : undefined,
      }) : null
  if (!current()) return true
  const reports = verified?.researchReports
  const archived = reports?.find(r => r.job?.id === h?.sourceResearchJobId)
  const metadata = archived?.reproducibility
  const base = metadata?.parameterGrid?.base
  const limits = metadata?.plan?.optimization
  const fp = verified?.fingerprint
  const available = verified?.dataset
  const min = limits?.min_trades
  const max = limits?.max_drawdown_percent
  const matches = verified && metadata && archived && market && fp && available && reports && h
    && available.symbol === market.symbol && available.timeframe === market.timeframe
    && (!market.endBefore || closedCandleCutoff(Date.parse(market.endBefore.replace(/Z$/, '') + 'Z'), market.timeframe) === Date.parse(available.endBeforeUtc + 'Z'))
    && market.strategy === (base?.strategy === 'sma_crossover' ? 'SMA Crossover' : 'EMA / VWAP')
    && min != null && max != null && min === market.assessmentMinimumTrades && max === market.assessmentMaxDrawdown
    && reports.length === completed.length && completed.length === AUTO_STOP_METHODS.length && completed.every(f => {
      const r = reports.find(row => row.job?.id === f.envelope?.job?.id)
      return r?.reproducibility?.parameterGrid?.base?.params?.sl_tp_method === f.method
        && r.reproducibility.evaluatedCandidates === f.candidateCount && r.report?.walk_forward?.windows?.length
        && r.report.final_selection?.selected_parameters?.params?.sl_tp_method === f.method
    })

  originalComparison.value = bundle
  autoHoldout.value = null
  autoMonte.value = null
  verifiedMonte.value = null
  nextPeriod.value = null
  archiveNotice.value = ''
  activeReport.value = null
  candidates.value = []
  selectedAutoMethod.value = null
  sessionStorage.removeItem('monte-carlo-report')
  sessionStorage.removeItem('selected-research-candidate')
  sessionStorage.removeItem('research-report')
  researchMode.value = 'automatic'
  const firstReport = restored.find(f => f.envelope)?.envelope
  const dataset = firstReport?.reproducibility?.dataset
  setup.strategy = firstReport?.reproducibility?.parameterGrid?.base?.strategy === 'sma_crossover' ? 'SMA Crossover' : 'EMA / VWAP'
  autoMarket.value = market ? { ...market, strategy: setup.strategy, symbol: dataset?.symbol ?? market.symbol,
    timeframe: dataset?.timeframe ?? market.timeframe } : null
  autoFamilies.value = restored.map(f => {
    const r = matches && f.status === 'completed' ? reports!.find(row => row.job?.id === f.envelope?.job?.id) : f.envelope
    const plan = r?.reproducibility?.plan?.optimization
    const walk = r?.report?.walk_forward
    return { ...f, envelope: r, evidence: walk && f.status === 'completed'
      ? assessAutoFamily(f.method, f.candidateCount, walk, r?.reproducibility?.initialCapital ?? 0,
        plan?.min_trades ?? market?.assessmentMinimumTrades ?? validation.minimumTrades,
        plan?.max_drawdown_percent ?? market?.assessmentMaxDrawdown ?? validation.maximumDrawdown)
      : undefined }
  })
  const challenger = recommendedAutoFamily.value
  if (matches && verified && h && market && fp && challenger?.envelope?.job?.id === h.sourceResearchJobId && challenger?.method === h.method) {
    // Dataset is the requested limit. Only the archived fingerprint establishes the actual coverage.
    const requested = Number.isSafeInteger(market.dataset) && market.dataset >= fp.bars ? market.dataset : fp.bars
    autoMarket.value = { ...market, dataset: requested, endBefore: available!.endBeforeUtc ?? '',
      actualHistory: `${fp.bars.toLocaleString()} archived closed candles: ${new Date(fp.firstTimestamp).toISOString()} – ${new Date(fp.lastTimestamp).toISOString()}. Requested ${requested.toLocaleString()}.` }
    const { sourceResearchJobId, method } = h
    const reference = verified.referenceStatus === 'verified' && Number.isFinite(verified.incumbentPnl)
      && Number.isSafeInteger(verified.incumbentTrades) && verified.incumbentTrades! >= 0
    autoHoldout.value = { ...verified.holdoutEvidence, sourceResearchJobId, method,
      incumbentPnl: reference ? verified.incumbentPnl : undefined, incumbentTrades: reference ? verified.incumbentTrades : undefined }
    if (bundle.monteCarlo && sameData(verified.monteCarloReport?.reproducibility?.config, automaticSimulation)) {
      autoMonte.value = riskSummary(verified.monteCarloReport, bundle.monteCarlo.jobId, sourceResearchJobId, challenger.evidence.oosTrades)
      if (autoMonte.value) verifiedMonte.value = verified.monteCarloReport!
    }
    if (verified.nextStatus === 'verified' && verified.nextPeriod?.job?.id && verified.nextPeriod.job.id === bundle.nextPeriod?.job?.id)
      nextPeriod.value = { ...verified.nextPeriod, sourceResearchJobId }
    archiveNotice.value = [!reference && 'Incumbent result unavailable.', bundle.monteCarlo && !autoMonte.value && 'Monte Carlo risk could not be verified.',
      bundle.nextPeriod && !nextPeriod.value && 'Next-period setup could not be verified.'].filter(Boolean).join(' ')
  }
  historicalComparison.value = hasFollowUp && !autoHoldout.value ? bundle : null
  const chosen = autoFamilies.value.find(f => f.method === bundle.selectedMethod && f.envelope) ?? rankedAutoFamilies.value[0]
  if (chosen) showAutoFamily(chosen.method)
  reportLabel.value = historicalComparison.value ? 'Historical comparison'
    : autoHoldout.value ? autoHoldout.value.pnl <= 0 ? 'Holdout needs review' : autoHoldout.value.trades < 30 ? 'Limited holdout' : 'Verified holdout'
    : 'Saved comparison'
  reportMessage.value = historicalComparison.value ? 'Follow-up evidence unavailable or inconsistent. Original results are preserved for export.'
    : autoHoldout.value ? 'Final period checked against the local Rust archive.' : 'Saved research results. No final period verified.'
  cacheAutoComparison()
  return true
}
const exportOriginal = () => downloadResearchReport(originalComparison.value, 'original-comparison.json')

const exportAutoComparison = () => {
  if (!autoFamilies.value.length) return
  downloadResearchReport(comparisonBundle(false), `auto-comparison-${setup.symbol}-${setup.timeframe}.json`)
}

const openReportPicker = () => reportInput.value?.click()

const importReport = async (event: Event) => {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file || isRunning.value) return
  const current = beginRequest()

  try {
    const text = await file.text()
    const parsed = JSON.parse(text)
    if (!current()) return
    const restored = await restoreAutoComparison(parsed, current)
    if (!current()) return
    if (!restored) {
      originalComparison.value = null
      historicalComparison.value = null
      autoHoldout.value = null
      autoMonte.value = null
      verifiedMonte.value = null
      nextPeriod.value = null
      archiveNotice.value = ''
      sessionStorage.removeItem('monte-carlo-report')
      researchMode.value = 'manual'
      autoFamilies.value = []
      selectedAutoMethod.value = null
      sessionStorage.removeItem('auto-research-comparison')
      applyReport(parsed, 'Imported report')
      cacheResearchReport(parsed)
    }
    if (!historicalComparison.value || researchMode.value === 'manual') reportMessage.value = `${file.name} loaded successfully.`
  } catch (error) {
    if (current()) reportMessage.value = error instanceof Error ? error.message : 'Could not read the report.'
  } finally {
    input.value = ''
  }
}

const valuesForAxis = (axis: ResearchAxis): unknown[] => {
  if (axis.type === 'values') return axis.values
  return numericAxisValues(axis.min, axis.max, axis.step, setup.maxCandidates)
}

const baseCommon = () => ({
  behavior_mode: 'Improved', atr_threshold_percent: false, atr_threshold_fl_percent: 1,
  reset_fl_on_opposite: true, fl_expiry_bars: 48, cooldown_bars: 48,
  adx_resume_threshold: 16, adx_resume_bars: 3, order_size_mode: 'percentOfEquity',
  order_size_value: 100, sl_tp_method: 'TrailingPercent', fixed_sl_perc: 1,
  fixed_tp_perc: 2, trailing_sl_perc: 3, fixed_tp_for_trailing_perc: 5,
  atr_length: 14, risk_perc: 1, risk_gearing: 1, atr_mult_rb: 1.5,
  reward_mult_rb: 2, close_on_opposite: true, parity_mode: true,
  fashionably_late_mode: 'Atr', atr_threshold_fl: 1.3, enable_max_drawdown: true,
  max_drawdown_perc: 22, enable_max_consecutive_losses: true,
  max_consecutive_losses: 5, enable_dmi_filter: true, dmi_length: 6,
  dmi_smoothing: 24, dmi_threshold: 14.05,
})

const defaultParamsForStrategy = (strategy: string): Record<string, unknown> => ({
  ...baseCommon(),
  ...(strategy === 'EMA / VWAP'
    ? { ema_length: 122, ema_source: 'High', vwap_anchor_period: 'Week', vwap_source: 'Open', trade_direction: 'Long' }
    : { fast_period: 10, slow_period: 73, trade_direction: 'Both' }),
})
const baseParams = ref<Record<string, unknown>>(defaultParamsForStrategy(setup.strategy))
axes.push(...createResearchAxes(setup.strategy, baseParams.value))
const baseParameterEntries = computed(() => Object.entries(baseParams.value).sort(([left], [right]) => left.localeCompare(right)))
const formatBaseValue = (value: unknown): string => {
  if (typeof value === 'boolean') return value ? 'On' : 'Off'
  return String(value ?? '—')
}
const choiceLabel = (value: string): string => ({
  OnClose: 'On Close', OnHighLow: 'On High/Low', Atr: 'ATR', HLC3: 'HLC3',
}[value] ?? value)

const intervalMinutes = computed(() => {
  const match = /^(\d+)(s|m|h|d|w|M)$/.exec(setup.timeframe)
  if (!match) return 60
  const value = Number(match[1])
  return value * ({ s: 1 / 60, m: 1, h: 60, d: 1440, w: 10080, M: 43200 }[match[2]] ?? 60)
})
const daysToBars = (days: number) => Math.max(1, Math.round((days * 1440) / intervalMinutes.value))

const runAutomaticResearch = async () => {
  if (!setup.symbol.trim() || !Number.isSafeInteger(setup.dataset) || setup.dataset < 100
      || !Number.isSafeInteger(setup.maxCandidates) || setup.maxCandidates < 1
      || (setup.endBefore && !Number.isFinite(Date.parse(`${setup.endBefore}Z`)))) {
    reportMessage.value = 'Check the research setup: symbol, dataset, candidate limit or UTC cutoff is invalid.'
    return
  }
  if (![validation.trainDays, validation.validateDays, validation.stepDays].every((days) => Number.isFinite(days) && days > 0)
      || !Number.isFinite(validation.maximumDrawdown) || validation.maximumDrawdown <= 0
      || !Number.isSafeInteger(validation.minimumTrades) || validation.minimumTrades < 1) {
    reportMessage.value = 'Check validation settings: windows, minimum trades and maximum drawdown must be positive.'
    return
  }
  if (![execution.initialCapital, execution.commissionPercent, execution.slippageTicks, execution.marginLongPercent, execution.marginShortPercent].every(Number.isFinite)
      || execution.initialCapital <= 0 || execution.commissionPercent < 0 || execution.slippageTicks < 0
      || execution.marginLongPercent < 0 || execution.marginShortPercent < 0) {
    reportMessage.value = 'Check execution assumptions: capital must be positive and costs and margin requirements cannot be negative.'
    return
  }
  let grids
  try { grids = createAutoFamilyGrids(setup.strategy, baseParams.value, setup.searchBudget) }
  catch (error) { reportMessage.value = error instanceof Error ? error.message : 'Could not create automatic search ranges.'; return }
  const total = grids.reduce((sum, family) => sum + family.candidateCount, 0)
  if (total > setup.maxCandidates) {
    reportMessage.value = `Automatic search needs ${number(total)} candidates across four methods, above the ${number(setup.maxCandidates)} safety limit.`
    return
  }

  const currentSetup = { ...setup }
  const incumbent = { strategy: setup.strategy === 'EMA / VWAP' ? 'ema_vwap' : 'sma_crossover', params: JSON.parse(JSON.stringify(baseParams.value)) }
  const currentExecution = { ...execution }
  const currentValidation = { ...validation, method: 'Rolling walk-forward' }
  validation.method = currentValidation.method
  const trainBars = daysToBars(currentValidation.trainDays)
  const validateBars = daysToBars(currentValidation.validateDays)
  const stepBars = daysToBars(currentValidation.stepDays)
  if (stepBars < validateBars) {
    reportMessage.value = 'Automatic comparison requires Step to be at least Validate, so OOS windows do not overlap and count the same trades twice.'
    return
  }
  const current = beginRequest()
  autoMarket.value = { ...setup, assessmentMaxDrawdown: validation.maximumDrawdown, assessmentMinimumTrades: validation.minimumTrades }
  originalComparison.value = null
  archiveNotice.value = ''
  verifiedMonte.value = null
  isRunning.value = true
  researchMode.value = 'automatic'
  autoWorkflowStage.value = 'Loading market data'
  historicalComparison.value = null
  autoHoldout.value = null
  autoMonte.value = null
  nextPeriod.value = null
  selectedAutoMethod.value = null
  autoFamilies.value = grids.map(({ method, candidateCount }) => ({ method, candidateCount, status: 'queued' }))
  candidates.value = []
  activeReport.value = null
  activeJob.value = null
  reportLabel.value = 'Running'
  reportMessage.value = 'Fetching one fixed market dataset for all four methods…'
  sessionStorage.removeItem('auto-research-comparison')
  sessionStorage.removeItem('research-report')
  sessionStorage.removeItem('selected-research-candidate')
  sessionStorage.removeItem('monte-carlo-report')

  try {
    await researchServerHealth().catch(() => {
      throw new Error('The local Rust research service is unavailable on port 8787. Start npm run dev:research and retry.')
    })
    const endTime = closedCandleCutoff(currentSetup.endBefore ? Date.parse(`${currentSetup.endBefore}Z`) : Date.now(), currentSetup.timeframe)
    if (!current()) return
    const [klines, filters] = await Promise.all([
      fetchBinanceKlines(currentSetup.symbol, currentSetup.timeframe, currentSetup.dataset, endTime),
      fetchSymbolFilters(currentSetup.symbol),
    ])
    if (!current()) return
    if (autoMarket.value && klines.length) autoMarket.value.actualHistory = `${klines.length.toLocaleString()} closed candles available: ${new Date(klines[0]!.timestamp).toISOString()} – ${new Date(klines[klines.length - 1]!.timestamp).toISOString()}. Requested ${currentSetup.dataset.toLocaleString()}.`
    const minimumBars = trainBars + 2 * validateBars + stepBars
    if (klines.length < minimumBars) {
      throw new Error(`The dataset has ${number(klines.length)} candles; at least ${number(minimumBars)} are needed for two walk-forward windows and a separate final holdout. Increase Dataset or shorten the windows.`)
    }
    const researchKlines = klines.slice(0, -validateBars)
    const finalCutoff = new Date(endTime).toISOString().slice(0, 19)
    if (autoMarket.value && currentSetup.endBefore) autoMarket.value.endBefore = finalCutoff
    const holdoutKlines = klines.slice(-validateBars)
    const largestWarmup = Math.max(...grids.map((family) => {
      const params = family.parameterGrid.base.params
      const period = family.parameterGrid.axes.find((axis) => axis.parameter === (currentSetup.strategy === 'EMA / VWAP' ? 'ema_length' : 'sma_slow_period'))
      return Math.max(Number(params.atr_length) || 0, ...((period?.values ?? []).map(Number))) + 1
    }))
    if (Math.floor(trainBars * 2 / 3) <= largestWarmup) {
      throw new Error(`Increase Train so the discovery period exceeds the ${number(largestWarmup)}-bar warmup.`)
    }
    const commonRequest = {
      klines: researchKlines,
      config: {
        commission_percent: currentExecution.commissionPercent,
        slippage_ticks: currentExecution.slippageTicks,
        tick_size: filters.tickSize,
        step_size: filters.stepSize,
        enforce_margin: currentExecution.enforceMargin,
        margin_long_percent: currentExecution.marginLongPercent,
        margin_short_percent: currentExecution.marginShortPercent,
      },
      initialCapital: currentExecution.initialCapital,
      flags: { price_to_tick: currentExecution.priceToTick, quantity_step: false, sl_tp_tick: false },
      plan: {
        optimization: { min_trades: currentValidation.minimumTrades, max_drawdown_percent: currentValidation.maximumDrawdown, min_profit_factor: currentValidation.minimumProfitFactor, score_metric: { composite: { drawdown_weight: 1, profit_factor_weight: 2 } } },
        walk_forward_optimization: { min_trades: currentValidation.trainingMinimumTrades, max_drawdown_percent: currentValidation.maximumDrawdown, min_profit_factor: null, score_metric: { composite: { drawdown_weight: 1, profit_factor_weight: 2 } } },
        walk_forward: { training_bars: trainBars, validation_bars: validateBars, step_bars: stepBars, anchored_training: currentValidation.method === 'Anchored walk-forward', max_windows: 100 },
        refinement: AUTO_REFINEMENT,
        calibration_bars: trainBars,
        incumbent,
        monte_carlo: null,
        monte_carlo_top_candidates: 1,
      },
      dataset: { symbol: currentSetup.symbol, timeframe: currentSetup.timeframe, endBeforeUtc: new Date(holdoutKlines[0]!.timestamp).toISOString().slice(0, 19), requestedBars: researchKlines.length },
    }
    for (const [index, family] of grids.entries()) {
      autoWorkflowStage.value = `Broad search and refinement · ${index + 1}/4`
      autoFamilies.value[index] = { method: family.method, candidateCount: family.candidateCount, status: 'running' }
      reportMessage.value = `Testing ${autoMethodLabel(family.method)} (${index + 1}/4)…`
      try {
        const job = await createResearchJob({ ...commonRequest, parameterGrid: family.parameterGrid })
        const envelope = await receiveJob(job, current, progress => {
          autoWorkflowStage.value = `${autoMethodLabel(family.method)} · ${progress.stage.replaceAll('_', ' ')}`
          reportMessage.value = `${autoMethodLabel(family.method)}: ${progress.message}`
        })
        if (!envelope) return
        const walkForward = envelope.report?.walk_forward
        if (!walkForward?.windows?.length) throw new Error('The native report has no complete walk-forward windows.')
        if (!envelope.report?.calibration || !envelope.report.final_selection?.confirmation) throw new Error('The Rust research service needs updating. Restart npm run dev to enable recent calibration and neighborhood checks.')
        const evidence = assessAutoFamily(family.method, family.candidateCount, walkForward,
          currentExecution.initialCapital, currentValidation.minimumTrades, currentValidation.maximumDrawdown)
        autoFamilies.value[index] = { method: family.method, candidateCount: family.candidateCount, status: 'completed', evidence, envelope }
      } catch (error) {
        if (!current()) return
        const reason = error instanceof Error ? error.message : 'Research job failed.'
        const status = reason.includes('Insufficient training evidence') ? 'insufficient' : 'failed'
        autoFamilies.value[index] = { method: family.method, candidateCount: family.candidateCount, status, error: reason }
      }
      cacheAutoComparison()
    }
    const leader = recommendedAutoFamily.value
    const first = leader ?? rankedAutoFamilies.value[0]
    if (first) showAutoFamily(first.method)
    if (!leader) {
      reportLabel.value = 'No qualifying challenger'
      reportMessage.value = 'No method qualified to challenge the existing setup. The final holdout remains unused and automatic Monte Carlo was skipped.'
      autoWorkflowStage.value = 'Needs review'
    } else {
      const selected = leader.envelope?.report?.final_selection
      const selectedParams = selected?.selected_parameters
      const sourceJobId = leader.envelope?.job?.id
      reportLabel.value = 'Checking holdout'
      if (!selectedParams || !sourceJobId) throw new Error('The selected method has no refined final candidate or native source job.')
      autoWorkflowStage.value = 'Checking untouched final period'
      reportMessage.value = `Testing ${autoMethodLabel(leader.method)} on the reserved final ${currentValidation.validateDays}-day period…`
      const holdoutJob = await createResearchJob({
        ...commonRequest,
        klines,
        candidates: [selectedParams, incumbent],
        plan: {
          first_trade_bar: researchKlines.length,
          optimization: { min_trades: 0, max_drawdown_percent: null, min_profit_factor: null, score_metric: { composite: { drawdown_weight: 1, profit_factor_weight: 2 } } },
          walk_forward: null, refinement: null, monte_carlo: null, monte_carlo_top_candidates: 1,
        },
        dataset: { symbol: currentSetup.symbol, timeframe: currentSetup.timeframe, endBeforeUtc: new Date(endTime).toISOString().slice(0, 19), requestedBars: validateBars },
      })
      const holdoutReport = await receiveJob(holdoutJob, current)
      if (!holdoutReport) return
      const rows = holdoutReport.report?.optimization?.evaluations ?? []
      const selectedRows = rows.filter(row => row.candidate_index === 0)
      const references = rows.filter(row => row.candidate_index === 1)
      const holdoutSummary = selectedRows.length === 1 && sameData(selectedRows[0]?.parameters, selectedParams)
        ? selectedRows[0]?.summary : undefined
      const incumbentSummary = references.length === 1 && sameData(references[0]?.parameters, incumbent)
        ? references[0]?.summary : undefined
      if (!holdoutSummary || !Number.isSafeInteger(holdoutSummary.total_trades) || holdoutSummary.total_trades! < 0 || ![holdoutSummary.total_trades, holdoutSummary.net_profit, holdoutSummary.max_drawdown_percent].every(Number.isFinite)) {
        throw new Error('The final holdout report has no complete candidate summary.')
      }
      autoHoldout.value = {
        method: leader.method, jobId: holdoutJob.id, sourceResearchJobId: sourceJobId,
        incumbentPnl: incumbentSummary?.net_profit, incumbentTrades: incumbentSummary?.total_trades,
        trades: holdoutSummary.total_trades ?? 0,
        pnl: holdoutSummary.net_profit ?? 0,
        drawdown: holdoutSummary.max_drawdown_percent ?? 0,
        profitFactor: holdoutSummary.profit_factor ?? 0,
      }
      cacheSelectedCandidate()
      cacheAutoComparison()
      const closedOosTrades = leader.envelope?.report?.walk_forward?.windows
        ?.reduce((total, window) => total + (window.validation_closed_trade_pnls?.length ?? 0), 0) ?? 0
      if (closedOosTrades < 30 || (selected.summary?.total_trades ?? 0) < 30) {
        reportLabel.value = 'Limited trade sample'
        reportMessage.value = `Final holdout is complete with ${autoHoldout.value.trades} trades. Automatic Monte Carlo needs at least 30 closed walk-forward and research-period trades; this run has ${closedOosTrades} walk-forward trades.`
      } else {
        autoWorkflowStage.value = 'Stress-testing walk-forward trades'
        reportMessage.value = 'Running Monte Carlo on the walk-forward selection and refined final candidate…'
        const monteJob = await createMonteCarloJob({
          closedTradePnls: [], initialCapital: currentExecution.initialCapital,
          config: automaticSimulation,
          dataset: { symbol: currentSetup.symbol, timeframe: currentSetup.timeframe, endBeforeUtc: currentSetup.endBefore ? finalCutoff : null },
          candidate: selectedParams, sourceResearchJobId: sourceJobId,
          fixedCandidateScope: 'research_period',
          holdoutEvidence: autoHoldout.value,
        })
        const monteReport = await receiveJob<RiskEnvelope>(monteJob, current, progress => { reportMessage.value = progress.message })
        if (!monteReport) return
        const meta = monteReport.reproducibility
        if (meta?.sourceResearchJobId !== sourceJobId || meta.holdoutEvidence?.jobId !== holdoutJob.id
          || !sameData(meta.candidate, selectedParams) || meta.primarySource !== 'walk_forward_oos'
          || meta.dataset?.symbol !== currentSetup.symbol || meta.dataset.timeframe !== currentSetup.timeframe
          || !sameData(meta.config, automaticSimulation)) throw new Error('Monte Carlo evidence does not match the selected setup.')
        autoMonte.value = riskSummary(monteReport, monteJob.id, sourceJobId, closedOosTrades)
        if (!autoMonte.value) throw new Error('The Monte Carlo report is missing trade or risk evidence.')
        verifiedMonte.value = monteReport
        sessionStorage.setItem('monte-carlo-report', JSON.stringify(monteReport))
        cacheAutoComparison()
        reportLabel.value = autoHoldout.value.pnl <= 0 ? 'Holdout needs review' : autoHoldout.value.trades < 30 ? 'Limited holdout' : 'Research run complete'
        reportMessage.value = `Broad search, refinement, walk-forward, untouched holdout and Monte Carlo are complete. The final period had ${autoHoldout.value.trades} trades and ${autoHoldout.value.pnl >= 0 ? 'positive' : 'negative'} P&L${autoHoldout.value.trades < 30 ? '; its small sample cannot establish robustness' : ''}.`
      }
      autoWorkflowStage.value = 'Calibrating next-period setup'
      reportMessage.value = 'Keeping the holdout verdict unchanged; calibrating a separate setup on the latest training window…'
      const nextBars = klines.slice(-trainBars)
      const leaderGrid = grids.find((family) => family.method === leader.method)!.parameterGrid
      const nextJob = await createResearchJob({
        ...commonRequest, klines: nextBars, parameterGrid: leaderGrid,
        plan: { ...commonRequest.plan, optimization: commonRequest.plan.walk_forward_optimization,
          calibration_bars: trainBars, walk_forward: null, incumbent: null },
        dataset: { symbol: currentSetup.symbol, timeframe: currentSetup.timeframe,
          endBeforeUtc: new Date(endTime).toISOString().slice(0, 19), requestedBars: nextBars.length },
      })
      const latest = await receiveJob(nextJob, current)
      if (!latest) return
      if (latest.report?.final_selection?.selected_parameters?.params?.sl_tp_method !== leader.method)
        throw new Error('The new calibration belongs to a different method.')
      nextPeriod.value = { ...latest, sourceResearchJobId: sourceJobId }
      reportMessage.value = 'Search, walk-forward, incumbent comparison and holdout checks are complete. A separate latest-window setup is ready to inspect in Backtest; it has no subsequent validation yet.'
      autoWorkflowStage.value = 'Complete'
    }
    cacheAutoComparison()
  } catch (error) {
    if (!current()) return
    const partial = autoFamilies.value.some((family) => family.status === 'completed')
    reportLabel.value = partial ? 'Follow-up incomplete' : 'Failed'
    autoWorkflowStage.value = partial ? 'Needs review' : 'Failed'
    reportMessage.value = `${partial ? 'The completed method reports remain available. ' : ''}${error instanceof Error ? error.message : 'Automatic research failed.'}`
    cacheAutoComparison()
  } finally {
    if (current()) isRunning.value = false
  }
}

const prepareRun = async () => {
  if (!setup.symbol.trim() || !Number.isSafeInteger(setup.dataset) || setup.dataset < 100
      || !Number.isSafeInteger(setup.maxCandidates) || setup.maxCandidates < 1
      || (setup.endBefore && !Number.isFinite(Date.parse(`${setup.endBefore}Z`)))) {
    reportMessage.value = 'Check the research setup: enter a symbol, at least 100 candles, a positive candidate limit and a valid UTC cutoff.'
    return
  }
  if (!enabledAxesCount.value) {
    reportMessage.value = 'Enable at least one parameter axis, even if it has only one value.'
    return
  }
  if (candidateCount.value < 1 || !Number.isSafeInteger(candidateCount.value)) {
    reportMessage.value = 'Check the enabled parameter ranges: each needs finite bounds, a positive step, and at least one value.'
    return
  }
  if (invalidWholeNumberAxis.value) {
    reportMessage.value = `${invalidWholeNumberAxis.value.label} needs whole-number start, end and step values.`
    return
  }
  const adxPause = axes.find((axis) => axis.id === 'dmi_threshold')
  const adxResume = axes.find((axis) => axis.id === 'adx_resume_threshold')
  const highestPause = adxPause?.type === 'numeric' && adxPause.enabled ? adxPause.max : Number(baseParams.value.dmi_threshold)
  const lowestResume = adxResume?.type === 'numeric' && adxResume.enabled ? adxResume.min : Number(baseParams.value.adx_resume_threshold)
  if (baseParams.value.enable_dmi_filter === true && highestPause > lowestResume) {
    reportMessage.value = 'The highest ADX pause value must not exceed the lowest ADX resume value.'
    return
  }
  if (![validation.trainDays, validation.validateDays, validation.stepDays].every((days) => Number.isFinite(days) && days > 0)) {
    reportMessage.value = 'Train, Validate and Step must be positive numbers of days.'
    return
  }
  if (![execution.initialCapital, execution.commissionPercent, execution.slippageTicks, execution.marginLongPercent, execution.marginShortPercent].every(Number.isFinite)
      || execution.initialCapital <= 0 || execution.commissionPercent < 0 || execution.slippageTicks < 0
      || execution.marginLongPercent < 0 || execution.marginShortPercent < 0) {
    reportMessage.value = 'Check execution assumptions: capital must be positive and costs and margin requirements cannot be negative.'
    return
  }
  if (candidateCount.value > setup.maxCandidates) {
    reportMessage.value = `${number(candidateCount.value)} combinations exceed the job safety limit of ${number(setup.maxCandidates)}.`
    return
  }
  const current = beginRequest()
  originalComparison.value = null
  archiveNotice.value = ''
  verifiedMonte.value = null
  isRunning.value = true
  autoFamilies.value = []
  selectedAutoMethod.value = null
  activeReport.value = null
  activeJob.value = null
  selectedRank.value = 1
  sessionStorage.removeItem('research-report')
  sessionStorage.removeItem('auto-research-comparison')
  sessionStorage.removeItem('selected-research-candidate')
  sessionStorage.removeItem('monte-carlo-report')
  reportLabel.value = 'Running'
  reportMessage.value = 'Fetching the fixed market dataset…'
  candidates.value = []
  try {
    await researchServerHealth().catch(() => {
      throw new Error('The local Rust research service is unavailable on port 8787. From frontend, start it with npm run dev:research (or start both services with npm run dev), then retry.')
    })
    const endTime = setup.endBefore ? Date.parse(`${setup.endBefore}Z`) : undefined
    if (!current()) return
    const [klines, filters] = await Promise.all([
      fetchBinanceKlines(setup.symbol, setup.timeframe, setup.dataset, endTime),
      fetchSymbolFilters(setup.symbol),
    ])
    if (!current()) return
    const parameterGrid = {
      base:
        setup.strategy === 'EMA / VWAP'
          ? { strategy: 'ema_vwap', params: { ...baseParams.value } }
          : { strategy: 'sma_crossover', params: { ...baseParams.value } },
      axes: axes.filter((axis) => axis.enabled).map((axis) => ({ parameter: axis.id, values: valuesForAxis(axis) })),
      max_candidates: setup.maxCandidates,
    }
    const job = await createResearchJob({
      klines,
      config: {
        commission_percent: execution.commissionPercent,
        slippage_ticks: execution.slippageTicks,
        tick_size: filters.tickSize,
        step_size: filters.stepSize,
        enforce_margin: execution.enforceMargin,
        margin_long_percent: execution.marginLongPercent,
        margin_short_percent: execution.marginShortPercent,
      },
      initialCapital: execution.initialCapital,
      flags: { price_to_tick: execution.priceToTick, quantity_step: false, sl_tp_tick: false },
      parameterGrid,
      plan: {
        optimization: { min_trades: validation.minimumTrades, max_drawdown_percent: validation.maximumDrawdown, min_profit_factor: validation.minimumProfitFactor, score_metric: { composite: { drawdown_weight: 1, profit_factor_weight: 2 } } },
        walk_forward_optimization: { min_trades: validation.trainingMinimumTrades, max_drawdown_percent: validation.maximumDrawdown, min_profit_factor: null, score_metric: { composite: { drawdown_weight: 1, profit_factor_weight: 2 } } },
        walk_forward: { training_bars: daysToBars(validation.trainDays), validation_bars: daysToBars(validation.validateDays), step_bars: daysToBars(validation.stepDays), anchored_training: validation.method === 'Anchored walk-forward', max_windows: 100 },
        monte_carlo: null,
        monte_carlo_top_candidates: 1,
      },
      dataset: { symbol: setup.symbol, timeframe: setup.timeframe, endBeforeUtc: setup.endBefore || null, requestedBars: setup.dataset },
    })
    const envelope = await receiveJob(job, current, progress => { reportMessage.value = progress.message })
    if (!envelope) return
    activeReport.value = envelope
    applyReport(envelope, 'Native Rust report')
    cacheResearchReport(envelope)
    reportMessage.value = `Completed and saved as ${job.id}.`
  } catch (error) {
    if (!current()) return
    reportLabel.value = 'Failed'
    reportMessage.value = error instanceof Error ? error.message : 'Optimization failed.'
  } finally {
    if (current()) isRunning.value = false
  }
}

const exportReport = () => {
  if (!activeReport.value) return
  downloadResearchReport(activeReport.value, `${activeReport.value.job?.id ?? 'research-report'}.json`)
}

const openMonteCarlo = () => {
  cacheSelectedCandidate()
  if (autoMonte.value && selectedRank.value === 0 && selectedAutoMethod.value === autoHoldout.value?.method && verifiedMonte.value) {
    sessionStorage.setItem('monte-carlo-report', JSON.stringify(verifiedMonte.value))
  }
  void router.push('/monte-carlo')
}

onMounted(async () => {
  const current = beginRequest()
  const autoCached = sessionStorage.getItem('auto-research-comparison')
  if (autoCached) {
    try {
      if (await restoreAutoComparison(JSON.parse(autoCached), current) || !current()) return
    } catch {
      if (!current()) return
      sessionStorage.removeItem('auto-research-comparison')
    }
  }
  const cached = sessionStorage.getItem('research-report')
  if (cached) {
    try {
      applyReport(JSON.parse(cached), 'Saved native report')
      researchMode.value = 'manual'
    } catch {
      sessionStorage.removeItem('research-report')
    }
  }
})

onActivated(() => {
  const handoff = consumeResearchHandoff()
  if (!handoff) return
  beginRequest()
  isRunning.value = false
  researchMode.value = 'automatic'
  autoFamilies.value = []
  autoHoldout.value = null
  autoMonte.value = null
  nextPeriod.value = null
  selectedAutoMethod.value = null
  setup.strategy = handoff.strategy === 'smaCross' ? 'SMA Crossover' : 'EMA / VWAP'
  setup.symbol = handoff.market.symbol
  setup.timeframe = handoff.market.timeframe
  setup.dataset = handoff.market.dataLimit
  setup.endBefore = handoff.market.endBeforeUtc ?? ''
  baseParams.value = { ...defaultParamsForStrategy(setup.strategy), ...handoff.parameters }
  replaceAxes()
  baseSettingsSource.value = 'Current Backtest form'
  execution.initialCapital = handoff.execution.initialCapital
  execution.commissionPercent = handoff.execution.commissionPercent
  execution.slippageTicks = handoff.execution.slippageTicks
  execution.enforceMargin = handoff.execution.marginEnforcementEnabled ?? false
  execution.marginLongPercent = handoff.execution.marginLongPercent ?? 100
  execution.marginShortPercent = handoff.execution.marginShortPercent ?? 100
  execution.priceToTick = handoff.execution.priceToTick ?? false
  candidates.value = []
  activeReport.value = null
  activeJob.value = null
  reportLabel.value = 'Not run'
  reportMessage.value = 'Loaded the current Backtest setup. Starting automatic research…'
  sessionStorage.removeItem('research-report')
  sessionStorage.removeItem('auto-research-comparison')
  sessionStorage.removeItem('selected-research-candidate')
  sessionStorage.removeItem('monte-carlo-report')
  void runAutomaticResearch()
})
</script>

<template>
  <div class="research-view">
    <header class="research-page-header">
      <div>
        <h1>Parameter Optimization</h1>
        <p>Define a bounded search, validate out of sample, and inspect stable candidates.</p>
      </div>
      <span class="research-status-badge">{{ reportLabel }}</span>
    </header>

    <section v-if="researchMode === 'automatic' && outcome" class="research-card" aria-label="Research assessment">
      <h2 class="research-card-title">{{ outcome.title }}</h2>
      <div class="research-card-body"><p>{{ outcome.detail }}</p><p v-if="autoMarket?.actualHistory">{{ autoMarket.actualHistory }}</p>
      <button v-if="outcome.title === 'Keep existing setup' && assessedEnvelope?.report?.incumbent?.parameters" type="button" class="research-secondary" @click="openCandidateInBacktest('existing')">Open existing setup in Backtest</button>
      <p v-if="nextPeriod">The tested setup and the latest-period setup are separate. Use the Backtest buttons below to inspect either one.</p></div>
    </section>
    <div class="research-mode-switch" role="group" aria-label="Optimization mode">
      <button type="button" :class="{ active: researchMode === 'automatic' }" :disabled="isRunning" @click="researchMode = 'automatic'">Automatic comparison</button>
      <button type="button" :class="{ active: researchMode === 'manual' }" :disabled="isRunning" @click="researchMode = 'manual'">Manual search</button>
    </div>

    <div class="research-layout optimize-layout" :class="{ 'optimize-layout--automatic': researchMode === 'automatic' }">
      <div class="research-column">
        <section class="research-card">
          <h2 class="research-card-title">Research Setup</h2>
          <div class="research-card-body research-field-grid">
            <div class="research-field">
              <label for="research-strategy">Strategy</label>
              <select id="research-strategy" v-model="setup.strategy">
                <option>EMA / VWAP</option>
                <option>SMA Crossover</option>
              </select>
              <FieldTooltip label="Strategy" text="Strategy whose parameters will be searched and validated." />
            </div>
            <div class="research-field">
              <label for="research-symbol">Symbol</label>
              <input id="research-symbol" v-model="setup.symbol" />
              <FieldTooltip label="Symbol" text="Market dataset used for every candidate in this optimization job." />
            </div>
            <div class="research-field">
              <label for="research-timeframe">Timeframe</label>
              <select id="research-timeframe" v-model="setup.timeframe">
                <option v-for="interval in ['1s', '1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w', '1M']" :key="interval">{{ interval }}</option>
              </select>
              <FieldTooltip label="Timeframe" text="Candle interval used to evaluate all candidates. Bar-based parameters represent different real time when this changes." />
            </div>
            <div class="research-field">
              <label for="research-bars">Dataset</label>
              <input id="research-bars" v-model.number="setup.dataset" type="number" min="100" />
              <FieldTooltip label="Dataset" text="Number of historical candles available to the optimization and walk-forward windows." />
            </div>
            <div class="research-field">
              <label for="research-cutoff">End before (UTC)</label>
              <input id="research-cutoff" v-model="setup.endBefore" type="datetime-local" />
              <FieldTooltip label="End before" text="Exclusive UTC cutoff for the optimization dataset. Fix this value to make research runs reproducible." />
            </div>
            <div class="research-field">
              <label for="candidate-limit">Candidate safety limit</label>
              <input id="candidate-limit" v-model.number="setup.maxCandidates" type="number" min="1" step="1000" />
              <FieldTooltip label="Candidate safety limit" text="Maximum combinations in one manual job or across the four automatic method families." />
            </div>
          </div>
        </section>

        <section class="research-card">
          <h2 class="research-card-title">Execution Assumptions</h2>
          <div class="research-card-body research-field-grid">
            <div class="research-field"><label for="research-capital">Initial capital</label><input id="research-capital" v-model.number="execution.initialCapital" type="number" min="0.01" /><FieldTooltip label="Initial capital" text="Starting equity used for every candidate. Carried over from Backtest when opened there." /></div>
            <div class="research-field"><label for="research-commission">Commission %</label><input id="research-commission" v-model.number="execution.commissionPercent" type="number" min="0" step="0.01" /><FieldTooltip label="Commission" text="Percentage charged on executed notional, matching the selected Backtest setup." /></div>
            <div class="research-field"><label for="research-slippage">Slippage ticks</label><input id="research-slippage" v-model.number="execution.slippageTicks" type="number" min="0" /><FieldTooltip label="Slippage" text="Additional adverse ticks on fills." /></div>
            <div class="research-field"><label for="research-margin">Simulate margin calls</label><input id="research-margin" v-model="execution.enforceMargin" class="research-compact-checkbox" type="checkbox" /><FieldTooltip label="Margin calls" text="Apply the same long and short margin requirements as the Backtest setup." /></div>
            <div v-if="execution.enforceMargin" class="research-field"><label for="research-long-margin">Long margin %</label><input id="research-long-margin" v-model.number="execution.marginLongPercent" type="number" min="0" max="100" /><FieldTooltip label="Long margin" text="Initial and maintenance margin requirement for long positions." /></div>
            <div v-if="execution.enforceMargin" class="research-field"><label for="research-short-margin">Short margin %</label><input id="research-short-margin" v-model.number="execution.marginShortPercent" type="number" min="0" max="100" /><FieldTooltip label="Short margin" text="Initial and maintenance margin requirement for short positions." /></div>
            <div class="research-field"><label for="research-round-tick">Round to exchange tick</label><input id="research-round-tick" v-model="execution.priceToTick" class="research-compact-checkbox" type="checkbox" /><FieldTooltip label="Exchange tick" text="Carries the Backtest rounding flag into native research jobs." /></div>
          </div>
        </section>

        <section class="research-card">
          <h2 class="research-card-title">Validation</h2>
          <div class="research-card-body research-field-grid">
            <div class="research-field">
              <label for="validation-method">Method</label>
              <select id="validation-method" v-model="validation.method" :disabled="researchMode === 'automatic'">
                <option>Rolling walk-forward</option>
                <option>Anchored walk-forward</option>
              </select>
              <FieldTooltip label="Validation method" text="Automatic research uses rolling windows to match its latest-window calibration. Manual search also supports anchored training, which expands from the original start." />
            </div>
            <div class="research-field">
              <label for="train-days">Train</label>
              <input id="train-days" v-model.number="validation.trainDays" type="number" min="1" />
              <FieldTooltip label="Train" text="Calendar days used to fit and rank parameter candidates in each walk-forward fold." />
            </div>
            <div class="research-field">
              <label for="validate-days">Validate</label>
              <input
                id="validate-days"
                v-model.number="validation.validateDays"
                type="number"
                min="1"
              />
              <FieldTooltip label="Validate" text="Calendar days kept out of sample to test candidates selected by the training window." />
            </div>
            <div class="research-field">
              <label for="step-days">Step</label>
              <input id="step-days" v-model.number="validation.stepDays" type="number" min="1" />
              <FieldTooltip label="Step" text="Calendar days the walk-forward window advances between consecutive folds." />
            </div>
            <div class="research-divider" />
            <div class="research-field">
              <label for="minimum-trades">{{ researchMode === 'automatic' ? 'Min research/OOS trades' : 'Min full-period trades' }}</label>
              <input
                id="minimum-trades"
                v-model.number="validation.minimumTrades"
                type="number"
                min="0"
              />
              <FieldTooltip label="Minimum trades" :text="researchMode === 'automatic' ? 'Minimum closed trades for research-period eligibility and for the automatic OOS family evidence check.' : 'Eligibility threshold for the full-dataset ranking. It does not reject out-of-sample results.'" />
            </div>
            <div class="research-field"><label for="minimum-train-trades">Min train trades</label><input id="minimum-train-trades" v-model.number="validation.trainingMinimumTrades" type="number" min="0" /><FieldTooltip label="Minimum training trades" text="Eligibility threshold when selecting one candidate within each walk-forward training window." /></div>
            <div class="research-field">
              <label for="maximum-drawdown">{{ researchMode === 'automatic' ? 'Max DD %' : 'Max full/train DD %' }}</label>
              <input
                id="maximum-drawdown"
                v-model.number="validation.maximumDrawdown"
                type="number"
                min="0"
              />
              <FieldTooltip label="Maximum drawdown" :text="researchMode === 'automatic' ? 'The automatic comparison checks the research and training drawdown, the worst validation window and the combined bar-close equity curve against this limit.' : 'Eligibility ceiling for full-dataset ranking and training-window selection. Out-of-sample drawdown is reported without filtering.'" />
            </div>
            <div class="research-field">
              <label for="minimum-pf">{{ researchMode === 'automatic' ? 'Min research-period PF' : 'Min full-period PF' }}</label>
              <input
                id="minimum-pf"
                v-model.number="validation.minimumProfitFactor"
                type="number"
                min="0"
                step="0.1"
              />
              <FieldTooltip label="Minimum profit factor" :text="researchMode === 'automatic' ? 'Eligibility threshold for the research-period ranking only. Walk-forward validation results remain untouched.' : 'Eligibility threshold for the full-dataset ranking only. Walk-forward validation results remain untouched.'" />
            </div>
            <div class="research-inline-notice">Walk-forward windows stay untouched during each training selection. {{ researchMode === 'automatic' ? 'Automatic comparison also checks OOS trades and drawdown after the run, so its leading method remains provisional.' : 'Manual thresholds select candidates on full-period and training data only.' }}</div>
          </div>
        </section>
      </div>

      <div class="research-column">
        <section v-if="researchMode === 'automatic'" class="research-card">
          <h2 class="research-card-title">Automatic strategy comparison <small>Four SL/TP methods</small></h2>
          <div class="research-card-body">
            <label for="search-budget">Search budget</label>
            <select id="search-budget" v-model.number="setup.searchBudget" :disabled="isRunning">
              <option :value="5000">Quick · 5,000 setups</option>
              <option :value="20000">Standard · 20,000 setups</option>
              <option :value="80000">Deep · 80,000 setups</option>
            </select>
            <p class="research-axis-intro">{{ number(autoCandidateTotal) }} distinct setups across four exit methods. Each training window tests signals, entries and exits together, then checks up to 20 finalists per method on two later parts of the training period.</p>
            <p class="research-axis-intro">The existing Backtest setup is the benchmark. The comparison uses the same dates, costs and risk profile. The last period is reserved for a final test.</p>
            <div class="research-button-row">
              <button class="research-primary" type="button" :disabled="isRunning || autoCandidateTotal < 1" @click="runAutomaticResearch">
                {{ isRunning ? 'Running automatic comparison…' : '▶ Find robust setups' }}
              </button>
            </div>
            <div v-if="autoFamilies.length" class="auto-family-list">
              <div v-for="family in autoFamilies" :key="family.method" class="auto-family-progress">
                <span>{{ autoMethodLabel(family.method) }}</span>
                <span>{{ number(family.candidateCount) }} candidates · {{ family.status }}<template v-if="family.error"> · {{ family.error }}</template></span>
              </div>
            </div>
            <p v-if="isRunning" class="research-axis-intro">Current stage: {{ autoWorkflowStage }}</p>
            <div v-if="reportMessage" class="research-inline-notice">{{ reportMessage }}</div>
            <p class="research-axis-intro auto-evidence-note">Methods are ranked on walk-forward evidence. The final holdout is checked once after a method is chosen and never feeds back into the search. Monte Carlo stresses the observed trades; it does not certify future returns.</p>
          </div>
        </section>

        <section v-if="researchMode === 'manual'" class="research-card">
          <h2 class="research-card-title">
            Parameter Search Space
            <small>Values belong to this job</small>
          </h2>
          <div class="research-card-body">
            <div class="research-field research-method-field">
              <label for="research-stop-method">SL/TP method</label>
              <select id="research-stop-method" v-model="stopMethod">
                <option value="RiskBased">Risk-based</option>
                <option value="FixedPercent">Fixed %</option>
                <option value="TrailingPercent">Trailing %</option>
                <option value="Combined">Combined</option>
              </select>
              <FieldTooltip label="SL/TP method" text="The selected method determines which stop and target parameters actually affect the strategy. Changing it here changes the base strategy for this research job." />
            </div>
            <p class="research-axis-intro">Current strategy values · {{ baseSettingsSource }}. Checked parameters vary between candidates; unchecked parameters stay fixed at the shown value. You can run now or adjust the search.</p>
            <p v-if="stopMethod !== 'RiskBased'" class="research-axis-intro">Order size stays fixed at {{ formatBaseValue(baseParams.order_size_value) }} {{ { percentOfEquity: '% equity', fixedQuantity: 'units', fixedValue: 'USDT' }[String(baseParams.order_size_mode) as 'percentOfEquity' | 'fixedQuantity' | 'fixedValue'] ?? String(baseParams.order_size_mode) }} for this job.</p>
            <p v-else class="research-axis-intro">Risk-based position size is calculated from Risk per trade and Position gearing; the Backtest order-size field does not apply.</p>
            <div class="axis-table">
              <div class="axis-row axis-head">
                <div class="axis-cell">Parameter</div>
                <div class="axis-cell">Optimize</div>
                <div class="axis-cell">Values / Range</div>
                <div class="axis-cell">Count</div>
              </div>

              <template v-for="(axis, index) in axes" :key="axis.id">
              <div v-if="index === 0 || axis.group !== axes[index - 1]?.group" class="axis-group-row">{{ axis.group }}</div>
              <div class="axis-row">
                <div class="axis-cell axis-name axis-name-with-help">
                  <span>{{ axis.label }}<small>Current: {{ axis.type === 'values' ? choiceLabel(axis.baseValue) : number(axis.baseValue, Number.isInteger(axis.baseValue) ? 0 : 2) }}</small></span>
                  <FieldTooltip :label="axis.label" :text="axisHelp[axis.id] ?? 'Parameter values included in the optimization search.'" />
                </div>
                <div class="axis-cell axis-check">
                  <input
                    v-model="axis.enabled"
                    type="checkbox"
                    :aria-label="`Optimize ${axis.label}`"
                  />
                </div>
                <div class="axis-cell">
                  <div v-if="!axis.enabled" class="axis-fixed-value">Fixed at {{ axis.type === 'values' ? choiceLabel(axis.baseValue) : number(axis.baseValue, Number.isInteger(axis.baseValue) ? 0 : 2) }}</div>
                  <div v-else-if="axis.type === 'numeric'" class="axis-range">
                    <input v-model.number="axis.min" type="number" :step="axis.wholeNumbers ? 1 : 'any'" />
                    <span>to</span>
                    <input v-model.number="axis.max" type="number" :step="axis.wholeNumbers ? 1 : 'any'" />
                    <span>step</span>
                    <input
                      v-model.number="axis.step"
                      type="number"
                      :min="axis.wholeNumbers ? 1 : 0.0001"
                      :step="axis.wholeNumbers ? 1 : 'any'"
                    />
                  </div>
                  <div v-else class="axis-values">
                    <label v-for="option in axis.options" :key="option" class="axis-choice">
                      <input type="checkbox" :checked="axis.values.includes(option)" :aria-label="`${axis.label}: ${choiceLabel(option)}`" @change="changeAxisChoice(axis, option, $event)" />
                      {{ choiceLabel(option) }}
                    </label>
                  </div>
                </div>
                <div class="axis-cell">{{ axisCount(axis) }}</div>
              </div>
              </template>
            </div>
            <div class="research-summary-line">
              <span
                ><strong>{{ number(candidateCount) }}</strong> combinations</span
              >
              <span>Estimated {{ estimatedSeconds }} s</span>
            </div>
            <div v-if="excludedCurrentAxes.length" class="research-inline-notice research-axis-warning">
              Current Backtest settings are excluded by: {{ excludedCurrentAxes.join(', ') }}. Adjust these selections if you want the exact current setup among the candidates.
            </div>

            <div class="research-button-row">
              <button class="research-primary" type="button" :disabled="isRunning || candidateCount < 1 || !enabledAxesCount" @click="prepareRun">
                {{ isRunning ? 'Running optimization…' : '▶ Run optimization' }}
              </button>
            </div>

            <div class="research-inline-notice">
              Search values are sent as job data to the native Rust runner; changing them does not require source-code changes.
            </div>
            <details class="base-settings-details">
              <summary>Base strategy settings · {{ baseSettingsSource }} ({{ baseParameterEntries.length }} fields)</summary>
              <p>These values are carried into the job. Enabled search ranges replace the corresponding base value for each candidate.</p>
              <dl class="base-settings-grid">
                <div v-for="[key, value] in baseParameterEntries" :key="key">
                  <dt>{{ key.replaceAll('_', ' ') }}</dt>
                  <dd>{{ formatBaseValue(value) }}</dd>
                </div>
              </dl>
            </details>
            <div v-if="reportMessage" class="research-inline-notice">{{ reportMessage }}</div>
          </div>
        </section>

        <section class="research-card">
          <h2 class="research-card-title">
            Execution Progress <small>{{ activeJob?.stage ?? 'Ready' }}</small>
          </h2>
          <div class="research-card-body">
            <div class="research-summary-line">
              <span>Stage progress</span>
              <span>{{ number(activeJob?.completed ?? 0) }} / {{ number(activeJob?.total || candidateCount) }}</span>
            </div>
            <div class="research-progress-track">
              <div class="research-progress-bar" :style="{ width: `${activeJob?.percent ?? 0}%` }" />
            </div>
          </div>
        </section>

        <section v-if="researchMode === 'automatic'" class="research-card">
          <h2 class="research-card-title">Walk-forward comparison <small>Provisional OOS ranking</small></h2>
          <p class="research-axis-intro auto-ranking-note">Methods that pass the evidence checks come first. Within each group, ranking uses compounded return and the larger of combined bar-close drawdown and worst intrabar window drawdown (5% floor).</p>
          <div v-if="rankedAutoFamilies.length" class="results-table-wrap">
            <table class="results-table auto-results-table">
              <thead><tr><th>Method</th><th>OOS P&amp;L</th><th>Trades</th><th>OOS curve DD</th><th>Worst window DD</th><th>Positive windows</th><th>Evidence</th></tr></thead>
              <tbody>
                <tr v-for="family in rankedAutoFamilies" :key="family.method" :class="{ selected: selectedAutoMethod === family.method }" :aria-selected="selectedAutoMethod === family.method" tabindex="0" @click="showAutoFamily(family.method)" @keydown.enter="showAutoFamily(family.method)" @keydown.space.prevent="showAutoFamily(family.method)">
                  <td>{{ autoMethodLabel(family.method) }}</td>
                  <td :class="family.evidence.oosPnl > 0 ? 'metric-positive' : 'metric-negative'">{{ family.evidence.oosPnl > 0 ? '+' : '' }}{{ number(family.evidence.oosPnl) }}</td>
                  <td>{{ family.evidence.oosTrades }}</td>
                  <td>{{ family.evidence.compoundedCloseDrawdown == null ? '—' : number(family.evidence.compoundedCloseDrawdown, 1) + '%' }}</td>
                  <td>{{ number(family.evidence.worstOosDrawdown, 1) }}%</td>
                  <td>{{ family.evidence.profitableWindows }}/{{ family.evidence.windows }}</td>
                  <td :class="family.evidence.eligible ? 'metric-positive' : 'metric-negative'">{{ family.evidence.eligible ? 'Pass' : 'Review' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-else class="research-card-body research-axis-intro">Run automatic comparison to see walk-forward evidence for all four methods.</div>
          <div v-if="rankedAutoFamilies.length" class="research-card-body">
            <div v-if="archiveNotice" class="research-inline-notice">{{ archiveNotice }}</div>
            <div v-if="historicalComparison" class="research-inline-notice">Historical report. Export comparison preserves the original follow-up results.</div>
            <div v-else-if="recommendedAutoFamily" class="research-inline-notice">Walk-forward challenger: {{ autoMethodLabel(recommendedAutoFamily.method) }}. It passed the OOS checks and beat the existing setup on compounded P&amp;L and in a majority of matching windows.</div>
            <div v-else class="research-inline-notice">A challenger needs an OOS pass, higher compounded P&amp;L than the existing setup and wins in over half of the matching windows.</div>
            <p v-if="selectedAutoMethod" class="research-axis-intro">{{ autoFamilies.find((family) => family.method === selectedAutoMethod)?.evidence?.reason }}</p>
            <div v-if="autoHoldout" class="research-inline-notice">
              Untouched final period · {{ autoMethodLabel(autoHoldout.method) }}: {{ autoHoldout.trades }} trades, {{ autoHoldout.pnl >= 0 ? '+' : '' }}{{ number(autoHoldout.pnl) }} USDT, {{ number(autoHoldout.drawdown, 1) }}% max DD. This result did not choose the method.
            </div>
            <div v-if="activeReport?.report?.incumbent" class="research-inline-notice">
              Existing Backtest setup on the same windows: {{ number(activeReport.report.incumbent.compounded_out_of_sample_net_profit) }} USDT · {{ activeReport.report.incumbent.total_validation_trades }} trades · {{ number(activeReport.report.incumbent.worst_validation_drawdown_percent, 1) }}% worst window DD. <template v-if="activeReport.report.incumbent.compounded_close_drawdown_percent != null">Combined equity curve DD: {{ number(activeReport.report.incumbent.compounded_close_drawdown_percent, 1) }}%.</template>
              This is a retrospective benchmark if you tuned those settings using these dates.
            </div>
            <div v-if="autoHoldout?.incumbentPnl !== undefined" class="research-inline-notice">
              Same final period: existing setup {{ number(autoHoldout.incumbentPnl) }} USDT / {{ autoHoldout.incumbentTrades }} trades;
              selected setup {{ number(autoHoldout.pnl) }} USDT / {{ autoHoldout.trades }} trades.
              {{ autoHoldout.pnl > autoHoldout.incumbentPnl && autoHoldout.trades >= 30 ? 'Higher P&L on this test; review risk and stability before replacing the existing setup.' : 'Replacement is not established. Keep the existing setup as the benchmark.' }}
            </div>
            <div v-if="nextPeriod?.report?.calibration" class="research-inline-notice">
              Next-period calibration: {{ dateLabel(nextPeriod.report.calibration.start_timestamp) }} – {{ dateLabel(nextPeriod.report.calibration.end_timestamp) }}.
              {{ describeParameters(nextPeriod.report.final_selection?.selected_parameters?.params ?? {}) }}.
              Uses the newest data, including the former holdout. This NEW setup has no later validation; the earlier holdout verdict applies only to the earlier setup. Recalibrate after the next {{ validation.stepDays }} days with new closed candles.
              <details class="parameter-details"><summary>All next-period parameters</summary><div class="parameter-scroll"><table><thead><tr><th>Parameter</th><th>Latest setup (not validated on later data)</th></tr></thead><tbody><tr v-for="(value, key) in nextPeriod.report.final_selection?.selected_parameters?.params" :key="key"><th scope="row">{{ String(key).replaceAll('_', ' ') }}</th><td>{{ formatBaseValue(value) }}</td></tr></tbody></table></div></details>
              <button type="button" class="research-secondary" @click="openCandidateInBacktest('latest')">Inspect latest setup in Backtest</button>
            </div>
            <div v-if="autoMonte" class="research-inline-notice">
              Automatic Monte Carlo · {{ autoMonte.sourceTrades }} walk-forward trades: 5th percentile {{ autoMonte.p05 >= 0 ? '+' : '' }}{{ number(autoMonte.p05) }} USDT, simulated loss share {{ number(autoMonte.lossProbability * 100, 1) }}%, 95th-percentile drawdown {{ number(autoMonte.p95Drawdown, 1) }}%.
              <button v-if="recommendedAutoFamily" class="research-secondary" type="button" @click="showAutoFamily(recommendedAutoFamily.method); openMonteCarlo()">View Monte Carlo</button>
            </div>
            <button class="research-secondary" type="button" @click="exportAutoComparison">Export comparison</button>
            <button v-if="originalComparison && !historicalComparison" class="research-secondary" type="button" @click="exportOriginal">Export original</button>
          </div>
          <div v-if="autoFamilies.some((family) => family.status === 'failed')" class="research-card-body">
            <p v-for="family in autoFamilies.filter((row) => row.status === 'failed')" :key="family.method" class="research-axis-intro metric-negative">{{ autoMethodLabel(family.method) }} failed: {{ family.error }}</p>
          </div>
        </section>
      </div>

      <div class="research-column">
        <section class="research-card">
          <h2 class="research-card-title">
            Best Candidates
            <small>{{ researchMode === 'automatic' ? 'Research-period' : 'Full-period' }} ranking {{ selectedAutoMethod && researchMode === 'automatic' ? `within ${autoMethodLabel(selectedAutoMethod)}` : '' }} · {{ reportLabel }}</small>
          </h2>
          <div class="results-table-wrap">
            <table class="results-table">
              <thead>
                <tr>
                  <th>Rank</th>
                  <th>Parameters</th>
                  <th>Net P&amp;L</th>
                  <th>Max DD</th>
                  <th>PF</th>
                  <th>Eligible</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="candidate in candidates"
                  :key="candidate.rank"
                  :class="{ selected: selectedRank === candidate.rank }"
                  :aria-selected="selectedRank === candidate.rank"
                  :tabindex="0"
                  @click="selectCandidate(candidate.rank)"
                  @keydown.enter="selectCandidate(candidate.rank)"
                  @keydown.space.prevent="selectCandidate(candidate.rank)"
                >
                  <td>{{ candidate.rank }}</td>
                  <td>{{ candidate.label }}</td>
                  <td :class="candidate.netProfit >= 0 ? 'metric-positive' : 'metric-negative'">
                    {{ candidate.netProfit >= 0 ? '+' : '' }}{{ number(candidate.netProfit) }}
                  </td>
                  <td>{{ number(candidate.drawdown, 1) }}%</td>
                  <td>{{ number(candidate.profitFactor, 3) }}</td>
                  <td>
                    <span :class="candidate.eligible ? 'status-check' : 'metric-negative'">{{
                      candidate.eligible ? '✓' : '×'
                    }}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section class="research-card">
          <h2 class="research-card-title">
            Return vs Drawdown
            <small v-if="candidates.length">{{ candidates.length }} ranked {{ candidates.length === 1 ? 'candidate' : 'candidates' }}{{ candidatePoints.length > candidates.length ? ' + refined setup' : '' }}</small>
          </h2>
          <div v-if="candidatePoints.length" class="chart-frame">
            <svg viewBox="0 0 560 255" role="img" aria-label="Return versus drawdown scatter plot">
              <g>
                <line
                  v-for="x in [55, 155, 255, 355, 455, 535]"
                  :key="`x${x}`"
                  :x1="x"
                  y1="18"
                  :x2="x"
                  y2="215"
                  class="chart-grid-line"
                />
                <line
                  v-for="y in [18, 67, 116, 165, 215]"
                  :key="`y${y}`"
                  x1="55"
                  :y1="y"
                  x2="535"
                  :y2="y"
                  class="chart-grid-line"
                />
              </g>
              <g>
                <circle
                  v-for="point in candidatePoints"
                  :key="point.rank"
                  :cx="point.x"
                  :cy="point.y"
                  :r="selectedRank === point.rank ? 7 : 4.5"
                  :fill="selectedRank === point.rank ? '#2699ff' : point.rank === 0 ? '#a9b7ff' : point.eligible ? '#46dd89' : '#72869b'"
                  :stroke="selectedRank === point.rank ? '#d8eeff' : 'none'"
                  stroke-width="2"
                >
                  <title>{{ point.rank > 0 ? `#${point.rank} · ` : '' }}{{ point.label }} · P&amp;L {{ number(point.netProfit) }} · DD {{ number(point.drawdown, 1) }}%</title>
                </circle>
              </g>
              <text x="270" y="247" text-anchor="middle" class="chart-axis-label">
                Maximum Drawdown
              </text>
              <text
                transform="translate(14,135) rotate(-90)"
                text-anchor="middle"
                class="chart-axis-label"
              >
                Net P&amp;L
              </text>
            </svg>
          </div>
          <p v-else class="research-card-body">Run or import an optimization report to see the candidates.</p>
          <p v-if="candidatePoints.length" class="scatter-caption">
            Higher means more net profit on the ranking period. Farther left means lower drawdown. Select a row to highlight its point in blue.
            <span v-if="candidatePoints.length > candidates.length">The extra point shows the refined setup. It is violet when a ranked row is selected.</span>
          </p>
        </section>

        <section class="research-card">
          <h2 v-if="activeReport?.report?.walk_forward" class="research-card-title">Report details</h2>
          <div v-if="activeReport?.report?.walk_forward" class="research-card-body">
            <div v-if="activeReport?.report?.calibration" class="research-inline-notice">Calibration: {{ dateLabel(activeReport.report.calibration.start_timestamp) }} – {{ dateLabel(activeReport.report.calibration.end_timestamp) }}. Ranking values cover the research period, not an untouched test.</div>
            <div v-if="recommendedAutoSelection?.confirmation" class="research-inline-notice">
              {{ recommendedAutoSelection.confirmation.finalists }} finalists reached inner confirmation. The selected setup returned {{ recommendedAutoSelection.confirmation.period_returns_percent.map(v => number(v, 2) + '%').join(' and ') }} on the two confirmation periods.
            </div>
            <div v-if="recommendedAutoSelection?.neighborhood" class="research-inline-notice">Nearby settings on calibration data: {{ recommendedAutoSelection.neighborhood.profitable }}/{{ recommendedAutoSelection.neighborhood.evaluated }} profitable, {{ recommendedAutoSelection.neighborhood.accepted }} pass the training rules; median P&amp;L {{ number(recommendedAutoSelection.neighborhood.median_net_profit) }} USDT. Selection compares the performance of nearby settings. This checks local sensitivity in training, not future performance.</div>
            <details v-if="parameterDetails.length" class="research-inline-notice parameter-details"><summary>All selected parameters</summary>
              <p>Selected setup compared with the original Backtest setup. Highlighted rows differ. Inactive settings are retained for reproducibility.</p>
              <div class="parameter-scroll"><table><thead><tr><th>Parameter</th><th>Selected</th><th>Original Backtest</th></tr></thead><tbody>
                <tr v-for="[key, value] in parameterDetails" :key="key" :class="{ changed: activeReport?.report?.incumbent && JSON.stringify(value) !== JSON.stringify(activeReport.report.incumbent.parameters.params[key]) }">
                  <th scope="row">{{ key.replaceAll('_', ' ') }}</th><td>{{ formatBaseValue(value) }}</td><td>{{ activeReport?.report?.incumbent ? formatBaseValue(activeReport.report.incumbent.parameters.params[key]) : '—' }}</td>
                </tr>
              </tbody></table></div>
            </details>
            <button v-if="parameterDetails.length" type="button" class="research-secondary" @click="openCandidateInBacktest()">Open selected setup in Backtest (same research dates)</button>
            <div v-if="researchMode === 'automatic' && recommendedAutoSelection?.selected_parameters && candidates.every((candidate) => !candidate.eligible)" class="research-inline-notice">
              None of the broad starting points passed the research-period filters. Refinement found the current setup shown below; the numbered rows remain visible as starting-point evidence.
            </div>
            <div v-if="recommendedAutoSelection?.selected_parameters" class="research-inline-notice">
              <strong>{{ activeReport?.report?.calibration ? 'Setup calibrated before the holdout:' : 'Setup selected on the research period:' }}</strong> {{ describeParameters(recommendedAutoSelection.selected_parameters.params ?? {}) }}. {{ activeReport?.report?.calibration ? 'It was chosen on the latest training window before the holdout;' : 'This older report selected it on the complete research period;' }} {{ autoHoldout && selectedAutoMethod === autoHoldout.method ? 'see Walk-forward comparison for its result on the final period.' : 'no separate final-period result is available for this setup.' }} Click a numbered row to inspect another research-period candidate.
            </div>
            <div class="research-summary-line">
              <span>Walk-forward selection · compounded OOS equity P&amp;L</span>
              <strong>{{ number(activeReport.report.walk_forward.compounded_out_of_sample_net_profit ?? 0) }} USDT · {{ activeReport.report.walk_forward.total_validation_trades ?? 0 }} trades / {{ activeReport.report.walk_forward.windows?.length ?? 0 }} windows</strong>
            </div>
            <div v-if="walkForwardClosedPnl != null" class="research-summary-line">
              <span>Closed-trade OOS P&amp;L used by Monte Carlo</span>
              <strong>{{ number(walkForwardClosedPnl) }} USDT</strong>
            </div>
            <div v-if="selectedCandidateRow" class="research-inline-notice">
              Candidate #{{ selectedCandidateRow.rank }} seeded {{ selectedCandidateRow.selectedWindows }} training windows; their refined setups had {{ number(selectedCandidateRow.selectedOosPnl) }} USDT in summed OOS equity P&amp;L and {{ selectedCandidateRow.selectedClosedOosPnl == null ? '—' : number(selectedCandidateRow.selectedClosedOosPnl) }} USDT from closed trades across {{ selectedCandidateRow.selectedOosTrades }} trades. The headline compounds window equity returns. Monte Carlo samples closed-trade P&amp;L only, so its source differs when a window ends with an open position.
              <span v-if="singleCandidateSearch">Only one candidate was tested, so its settings stayed fixed across all windows. These windows are not independent evidence if the candidate was originally chosen by looking at the same history.</span>
              <span v-else>This is not an OOS test of the same fixed candidate in every window; automatic refinement can change a seed's settings inside each training period.</span>
            </div>
            <details v-if="activeReport.report.walk_forward.windows?.length" class="walk-forward-details">
              <summary>Inspect {{ activeReport.report.walk_forward.windows.length }} walk-forward windows</summary>
              <div class="results-table-wrap walk-forward-table-wrap">
                <table class="results-table">
                  <thead><tr><th>Window</th><th>Selected in training</th><th>Train bars</th><th>OOS bars</th><th>Train trades</th><th>OOS trades</th><th>OOS equity P&amp;L</th><th>Closed P&amp;L</th><th>OOS DD</th></tr></thead>
                  <tbody>
                    <tr v-for="window in activeReport.report.walk_forward.windows" :key="window.window_index" :class="{ selected: window.selected_candidate_index === selectedCandidateRow?.candidateIndex }">
                      <td>{{ (window.window_index ?? 0) + 1 }}</td>
                      <td>{{ describeParameters(window.selected_parameters?.params ?? {}) }}</td>
                      <td>{{ window.training_start ?? '—' }}–{{ window.training_end_exclusive ?? '—' }}</td>
                      <td>{{ window.validation_start ?? '—' }}–{{ window.validation_end_exclusive ?? '—' }}</td>
                      <td>{{ window.training_summary?.total_trades ?? '—' }}</td>
                      <td>{{ window.validation_summary?.total_trades ?? '—' }}</td>
                      <td :class="(window.validation_summary?.pnl_total ?? 0) >= 0 ? 'metric-positive' : 'metric-negative'">{{ number(window.validation_summary?.pnl_total ?? 0) }}</td>
                      <td>{{ window.validation_closed_trade_pnls ? number(window.validation_closed_trade_pnls.reduce((sum, pnl) => sum + pnl, 0)) : '—' }}</td>
                      <td>{{ number(window.validation_summary?.max_drawdown_percent ?? 0, 1) }}%</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p class="walk-forward-note">Bar ranges are zero-based; end indices are exclusive. Each OOS window starts flat and follows its own untouched broad search and refinement on training data.</p>
            </details>
          </div>
          <div class="research-card-body research-button-row">
            <input
              ref="reportInput"
              hidden
              type="file"
              accept="application/json,.json"
              @change="importReport"
            />
            <button class="research-secondary" type="button" :disabled="isRunning" @click="openReportPicker">
              Import report
            </button>
            <button class="research-secondary" type="button" :disabled="!activeReport" @click="exportReport">
              Export report
            </button>
            <button class="research-primary" type="button" :disabled="!candidates.length" @click="openMonteCarlo">
              {{ autoMonte && selectedRank === 0 && selectedAutoMethod === autoHoldout?.method ? 'View Monte Carlo' : 'Run Monte Carlo' }}
            </button>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.parameter-details summary { cursor: pointer; font-weight: 600; padding: 6px 0; }
.parameter-scroll { overflow-x: auto; max-height: 540px; margin-top: 12px; }
.parameter-details table { width: 100%; border-collapse: collapse; text-align: left; }
.parameter-details th, .parameter-details td { padding: 9px 12px; border-bottom: 1px solid #2d4755; overflow-wrap: anywhere; }
.parameter-details thead th { position: sticky; top: 0; background: #172e3b; z-index: 1; }
.parameter-details tbody th { font-weight: 500; text-transform: capitalize; width: 44%; }
.parameter-details tbody tr:nth-child(even) { background: #ffffff04; }
.parameter-details tr.changed td:nth-child(2) { color: #6ac7ff; font-weight: 700; background: #1b456044; }
.parameter-details td { font-variant-numeric: tabular-nums; }
</style>
