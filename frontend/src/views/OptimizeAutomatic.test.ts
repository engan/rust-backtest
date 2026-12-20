import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import OptimizeView from './OptimizeView.vue'
import { consumeBacktestHandoff } from '@/services/researchHandoff'

const mocks = vi.hoisted(() => ({
  verifyHoldout: vi.fn(),
  createResearchJob: vi.fn(),
  createMonteCarloJob: vi.fn(),
  getResearchReport: vi.fn(),
  downloadResearchReport: vi.fn(),
  waitForResearchJob: vi.fn(),
  fetchBinanceKlines: vi.fn(),
  fetchSymbolFilters: vi.fn(),
}))

vi.mock('@/services/researchAPI', () => ({
  verifyHoldout: mocks.verifyHoldout,
  createResearchJob: mocks.createResearchJob,
  createMonteCarloJob: mocks.createMonteCarloJob,
  getResearchReport: mocks.getResearchReport,
  waitForResearchJob: mocks.waitForResearchJob,
  researchServerHealth: vi.fn().mockResolvedValue({ status: 'ok' }),
  downloadResearchReport: mocks.downloadResearchReport,
  unwrapResearchReport: (value: { report?: unknown }) => value.report ?? value,
}))
vi.mock('@/services/binanceAPI', () => ({
  fetchBinanceKlines: mocks.fetchBinanceKlines,
  fetchSymbolFilters: mocks.fetchSymbolFilters,
}))

// Solve the last window so the four returns compound to the specified P&L on 10,000.
function windowsFor(pnl: number, firstThree: number[]) {
  const equity = firstThree.reduce((balance, profit) => balance * (1 + profit / 10000), 10000)
  return [...firstThree, ((10000 + pnl) / equity - 1) * 10000]
}
const incumbentWindows = windowsFor(1000, [300, 300, 300])
const defaultEvidence: Record<string, { pnl: number; trades: number; dd: number; windows: number[] }> = {
  RiskBased: { pnl: 300, trades: 40, dd: 12, windows: windowsFor(300, [100, 100, 100]) },
  FixedPercent: { pnl: 1200, trades: 52, dd: 15, windows: windowsFor(1200, [420, 420, 400]) },
  TrailingPercent: { pnl: 800, trades: 44, dd: 5, windows: windowsFor(800, [350, 350, 40]) },
  Combined: { pnl: 4000, trades: 8, dd: 30, windows: windowsFor(4000, [500, 500, 500]) },
}
let evidence: typeof defaultEvidence

async function mountOptimizer() {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/optimize', component: OptimizeView },
    { path: '/', component: { template: '<main />' } },
    { path: '/monte-carlo', component: { template: '<main />' } },
  ] })
  await router.push('/optimize')
  return mount(OptimizeView, { global: { plugins: [router], stubs: { FieldTooltip: true } } })
}

async function runComparison() {
  const wrapper = await mountOptimizer()
  await wrapper.get('#train-days').setValue('20')
  await wrapper.get('#validate-days').setValue('15')
  await wrapper.get('#step-days').setValue('15')
  await wrapper.get('.research-column:nth-child(2) button.research-primary').trigger('click')
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  vi.clearAllMocks()
  evidence = structuredClone(defaultEvidence)
  sessionStorage.clear()
  mocks.fetchBinanceKlines.mockResolvedValue(Array.from({ length: 2000 }, (_, i) => ({ timestamp: 1704067200000 + i * 3600000, open: 100, high: 101, low: 99, close: 100, volume: 100 })))
  mocks.fetchSymbolFilters.mockResolvedValue({ tickSize: 0.01, stepSize: 0.001 })
  mocks.createResearchJob.mockImplementation(async (request) => ({
    id: request.parameterGrid ? `${request.plan.walk_forward ? 'research' : 'calibration'}-${request.parameterGrid.base.params.sl_tp_method}` : 'holdout',
    status: 'queued', stage: 'queued', completed: 0, total: 0, percent: 0, message: 'Queued', createdAt: '',
  }))
  mocks.createMonteCarloJob.mockResolvedValue({
    id: 'monte', status: 'queued', stage: 'queued', completed: 0, total: 0, percent: 0, message: 'Queued', createdAt: '',
  })
  mocks.waitForResearchJob.mockImplementation(async (id) => ({
    id, status: 'completed', stage: 'complete', completed: 1, total: 1, percent: 100, message: 'Complete', createdAt: '',
  }))
  mocks.verifyHoldout.mockImplementation(async request => {
    if (request.holdoutEvidence.pnl !== -200 || request.sourceResearchJobId !== 'research-FixedPercent') return { status: 'mismatch' }
    const researchReports = await Promise.all(request.researchJobIds.map((id: string) => mocks.getResearchReport(id)))
    const h = mocks.createResearchJob.mock.calls[4]![0]
    return { status: 'verified', holdoutEvidence: request.holdoutEvidence, researchReports,
      dataset: h.dataset, fingerprint: { bars: h.klines.length, firstTimestamp: h.klines[0].timestamp, lastTimestamp: h.klines.at(-1).timestamp },
      referenceStatus: 'verified', incumbentPnl: 500, incumbentTrades: 5,
      nextStatus: 'verified', nextPeriod: await mocks.getResearchReport(request.nextPeriodJobId),
      riskStatus: 'unverified' }
  })
  mocks.getResearchReport.mockImplementation(async (id) => {
    const pair = mocks.createResearchJob.mock.calls.find(([r]) => r.plan.first_trade_bar)?.[0].candidates
    if (id === 'holdout') return { job: { id }, report: { optimization: { evaluations: [{ candidate_index: 1, parameters: pair[1], summary: { net_profit: 500, total_trades: 5, max_drawdown_percent: 3, profit_factor: 1.8 } }, { candidate_index: 0, parameters: pair[0], summary: { net_profit: -200, total_trades: 4, max_drawdown_percent: 4, profit_factor: 0.8 } }] } } }
    if (id === 'monte') {
      const req = mocks.createMonteCarloJob.mock.calls[0]![0]
      return { job: { id }, reproducibility: { ...req, primarySource: 'walk_forward_oos' }, report: { monte_carlo: { source_trades: evidence[req.candidate.params.sl_tp_method]!.trades, probability_of_loss: 0.1, net_profit: { p05: -100 }, max_drawdown_percent: { p95: 15 } } } }
    }
    const method = String(id).replace(/^(research|calibration)-/, '')
    const request = mocks.createResearchJob.mock.calls.find(([value]) => value.parameterGrid?.base.params.sl_tp_method === method && Boolean(value.plan.walk_forward) === String(id).startsWith('research-'))?.[0]
    const result = evidence[method]!
    return {
      job: { id },
      reproducibility: { plan: request.plan, evaluatedCandidates: request.parameterGrid.max_candidates, parameterGrid: request.parameterGrid, dataset: request.dataset, initialCapital: 10000, config: request.config, flags: request.flags, fingerprint: { bars: request.klines.length } },
      report: {
        calibration: { start_timestamp: request.klines[request.klines.length - request.plan.calibration_bars].timestamp,
          end_timestamp: request.klines.at(-1).timestamp, bars: request.plan.calibration_bars, training_summary: { net_profit: 100, total_trades: 12 } },
        incumbent: request.plan.incumbent ? { parameters: request.plan.incumbent, compounded_out_of_sample_net_profit: 1000,
          total_validation_trades: 40, profitable_windows: 4, worst_validation_drawdown_percent: 10, compounded_close_drawdown_percent: 12, windows: incumbentWindows.map(pnl_total => ({ pnl_total })) } : undefined,
        optimization: { evaluations: [{ candidate_index: 0, parameters: request.parameterGrid.base, rejection_reasons: [], summary: { net_profit: result.pnl, total_trades: 50, max_drawdown_percent: result.dd, profit_factor: 1.5 } }] },
        final_selection: { seed_candidate_index: 0, selected_parameters: { ...request.parameterGrid.base, params: { ...request.parameterGrid.base.params, ema_length: request.plan.walk_forward ? 136 : 148 } }, summary: { net_profit: result.pnl, total_trades: 50, max_drawdown_percent: result.dd, profit_factor: 1.5 }, evaluated_candidates: 40, confirmation: { finalists: 20, discovery_bars: 320, period_returns_percent: [1,2] }, neighborhood: { evaluated: 5, accepted: 5, profitable: 4, median_net_profit: 200 } },
        walk_forward: {
          compounded_out_of_sample_net_profit: result.pnl,
          total_validation_trades: result.trades,
          worst_validation_drawdown_percent: result.dd, compounded_close_drawdown_percent: result.dd,
          profitable_windows: result.windows.filter(pnl => pnl > 0).length,
          windows: result.windows.map((pnl_total, window_index) => ({ window_index, selected_candidate_index: 0, validation_summary: { pnl_total, total_trades: result.trades / 4 }, validation_closed_trade_pnls: Array.from({ length: result.trades / 4 }, () => pnl_total / (result.trades / 4)) })),
        },
      },
    }
  })
})

describe('one-click automatic optimization', () => {
  it('sends the first incumbent-beating method to the only holdout, Monte Carlo and next calibration', async () => {
    const wrapper = await runComparison()

    expect(mocks.fetchBinanceKlines).toHaveBeenCalledOnce()
    expect(mocks.createResearchJob).toHaveBeenCalledTimes(6)
    const requests = mocks.createResearchJob.mock.calls.slice(0, 4).map(([request]) => request)
    expect(requests.map((request) => request.parameterGrid.base.params.sl_tp_method))
      .toEqual(['RiskBased', 'FixedPercent', 'TrailingPercent', 'Combined'])
    expect(requests.every((request) => request.klines === requests[0].klines && request.config.commission_percent === 0.05)).toBe(true)
    expect(requests[0].klines).toHaveLength(1640)
    expect(mocks.createResearchJob.mock.calls[4]?.[0].klines).toHaveLength(2000)
    expect(mocks.createResearchJob.mock.calls[4]?.[0].plan.first_trade_bar).toBe(1640)
    const rows = wrapper.findAll('.auto-results-table tbody tr')
    expect(rows.slice(0, 2).map(row => row.get('td').text())).toEqual(['Trailing %', 'Fixed %'])
    expect(rows.slice(0, 2).map(row => row.findAll('td').at(-1)?.text())).toEqual(['Pass', 'Pass'])
    expect(mocks.createResearchJob.mock.calls[4]?.[0].candidates[0].params).toMatchObject({ sl_tp_method: 'FixedPercent', ema_length: 136 })
    expect(mocks.createResearchJob.mock.calls[5]?.[0].parameterGrid.base.params.sl_tp_method).toBe('FixedPercent')
    expect(mocks.createMonteCarloJob).toHaveBeenCalledOnce()
    expect(mocks.createMonteCarloJob.mock.calls[0]?.[0].sourceResearchJobId).toBe('research-FixedPercent')
    expect(mocks.createMonteCarloJob.mock.calls[0]?.[0].candidate.params).toMatchObject({ sl_tp_method: 'FixedPercent', ema_length: 136 })
    expect(mocks.createMonteCarloJob.mock.calls[0]?.[0].fixedCandidateScope).toBe('research_period')
    expect(wrapper.get('[aria-label="Research assessment"]').text()).toContain('Keep existing setup')
    expect(mocks.createResearchJob.mock.calls[0]?.[0].parameterGrid.axes).toContainEqual({ parameter: 'enable_dmi_filter', values: [false, true] })
    expect(mocks.createMonteCarloJob.mock.calls[0]?.[0].holdoutEvidence)
      .toMatchObject({ jobId: 'holdout', trades: 4, pnl: -200 })
    expect(wrapper.get('.auto-results-table').text()).toContain('Fixed %')
    expect(wrapper.get('.auto-results-table').text()).toContain('Combined')
    expect(wrapper.text()).toContain('Walk-forward challenger: Fixed %')
    expect(wrapper.text()).toContain('Untouched final period')
    expect(wrapper.text()).toContain('Holdout needs review')
    expect(wrapper.text()).toContain('no subsequent validation yet')
    expect(mocks.createResearchJob.mock.calls[5]?.[0].klines).toHaveLength(480)
    expect(requests[0].plan.calibration_bars).toBe(480)
    expect(requests[0].plan.incumbent.params.trailing_sl_perc).toBe(3)
    expect(requests[0].plan.incumbent.params.fixed_tp_for_trailing_perc).toBe(5)
    expect(requests[0].parameterGrid.base.params.fixed_tp_for_trailing_perc).toBe(6)
    expect(wrapper.text()).toContain('existing setup 500 USDT / 5 trades')
    expect(wrapper.text()).toContain('This NEW setup has no later validation')
    expect((wrapper.get('#research-bars').element as HTMLInputElement).value).toBe('15095')
    expect(mocks.createResearchJob.mock.calls[4]?.[0].candidates).toHaveLength(2)
    expect((wrapper.get('#candidate-limit').element as HTMLInputElement).value).toBe('100000')
    expect(JSON.parse(sessionStorage.getItem('selected-research-candidate') ?? '{}').sourceResearchJobId)
      .toBe('research-FixedPercent')
    expect(JSON.parse(sessionStorage.getItem('selected-research-candidate') ?? '{}').fixedCandidateScope)
      .toBe('research_period')
    wrapper.unmount()

    const restored = await mountOptimizer()
    await flushPromises()
    const existing = restored.get('[aria-label="Research assessment"] button')
    expect(existing.text()).toBe('Open existing setup in Backtest')
    await existing.trigger('click')
    expect(consumeBacktestHandoff()).toMatchObject({
      source: 'existing', strategy: 'emaVwap', parameters: requests[0].plan.incumbent.params,
      market: { dataLimit: 1640, endBeforeUtc: requests[0].dataset.endBeforeUtc },
      execution: { tickSize: 0.01, stepSize: 0.001, commissionPercent: 0.05 },
    })
    expect(restored.text()).toContain('Holdout needs review')
    expect(restored.text()).toContain('Untouched final period')
    expect(restored.text()).toContain('This NEW setup has no later validation')
    expect((restored.get('#research-bars').element as HTMLInputElement).value).toBe('15095')
    expect(restored.text()).toContain(`${(2000).toLocaleString()} archived closed candles`)
    restored.unmount()
  })

  it.each([
    [36, 'New setup performed better within your risk limits'],
    [8, 'Insufficient evidence'],
  ])('uses the final sample of %i trades in its verdict', async (trades, verdict) => {
    const normal = mocks.getResearchReport.getMockImplementation()!
    mocks.getResearchReport.mockImplementation(async (id) => {
      if (id !== 'holdout') return normal(id)
      const pair = mocks.createResearchJob.mock.calls[4]![0].candidates
      return { job: { id }, report: { optimization: { evaluations: [
        { candidate_index: 0, parameters: pair[0], summary: { net_profit: 700, total_trades: trades, max_drawdown_percent: 5 } },
        { candidate_index: 1, parameters: pair[1], summary: { net_profit: 200, total_trades: 35 } },
      ] } } }
    })
    const wrapper = await runComparison()
    expect(wrapper.get('[aria-label="Research assessment"]').text()).toContain(verdict)
    wrapper.unmount()
  })

  it('keeps the original ranking when two challengers qualify, even if the selected one loses its holdout', async () => {
    Object.assign(evidence.TrailingPercent!, { pnl: 1400, windows: windowsFor(1400, [420, 420, 400]) })
    const wrapper = await runComparison()
    const holdouts = mocks.createResearchJob.mock.calls.filter(([job]) => job.plan.first_trade_bar != null)
    expect(holdouts).toHaveLength(1)
    expect(holdouts[0]![0].candidates[0].params.sl_tp_method).toBe('TrailingPercent')
    expect(wrapper.get('[aria-label="Research assessment"]').text()).toContain('Keep existing setup')
    expect(mocks.createMonteCarloJob.mock.calls[0]?.[0].sourceResearchJobId).toBe('research-TrailingPercent')
    wrapper.unmount()
  })

  it.each([
    { pnl: 1000, firstThree: [420, 420, 400], reason: 'equal compounded P&L despite three window wins' },
    { pnl: 1200, firstThree: [600, 600, 40], reason: 'only half of the windows won despite higher P&L' },
  ])('leaves the holdout unused for $reason', async ({ pnl, firstThree }) => {
    Object.assign(evidence.FixedPercent!, { pnl, windows: windowsFor(pnl, firstThree) })
    const wrapper = await runComparison()
    // Combined beats the benchmark but fails both the ordinary trade and risk limits.
    expect(wrapper.get('[aria-label="Research assessment"]').text()).toContain('Insufficient evidence')
    expect(mocks.createResearchJob).toHaveBeenCalledTimes(4)
    expect(mocks.createMonteCarloJob).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps a documented incumbent when all four OOS-qualified methods lose on both measures', async () => {
    for (const method of Object.keys(evidence)) evidence[method] = { pnl: 800, dd: 5, trades: 44, windows: windowsFor(800, [350, 299, 120]) }
    const wrapper = await runComparison()
    const rows = wrapper.findAll('.auto-results-table tbody tr')
    expect(rows.map(row => row.findAll('td').at(-1)?.text())).toEqual(['Pass', 'Pass', 'Pass', 'Pass'])
    const assessment = wrapper.get('[aria-label="Research assessment"]').text()
    expect(assessment).toContain('Keep existing setup')
    expect(assessment).toContain('1/4 windows')
    expect(mocks.createResearchJob).toHaveBeenCalledTimes(4)
    expect(mocks.createMonteCarloJob).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each(['unpaired window', 'missing window P&L', 'missing compounded P&L', 'missing continuous DD'])(
    'requires complete comparison evidence for an otherwise qualifying challenger (%s)', async (gap) => {
      const normal = mocks.getResearchReport.getMockImplementation()!
      mocks.getResearchReport.mockImplementation(async (id) => {
        const envelope = await normal(id)
        if (id === 'research-FixedPercent') {
          const baseline = envelope.report.incumbent
          if (gap === 'unpaired window') baseline.windows.pop()
          if (gap === 'missing window P&L') delete baseline.windows[0].pnl_total
          if (gap === 'missing compounded P&L') delete baseline.compounded_out_of_sample_net_profit
          if (gap === 'missing continuous DD') delete envelope.report.walk_forward.compounded_close_drawdown_percent
        }
        return envelope
      })
      const wrapper = await runComparison()
      expect(wrapper.get('[aria-label="Research assessment"]').text()).toContain('Insufficient evidence')
      expect(mocks.createResearchJob).toHaveBeenCalledTimes(4)
      expect(mocks.createMonteCarloJob).not.toHaveBeenCalled()
      wrapper.unmount()
    })

  it.each(['legacy v1', 'legacy v2', 'other holdout job', 'other Monte Carlo source', 'other calibration source'])(
    'preserves incompatible follow-ups as history across import, cache, restore and export (%s)', async (variant) => {
      const wrapper = await runComparison()
      const cacheKey = 'auto-research-comparison'
      const bundle = JSON.parse(sessionStorage.getItem(cacheKey)!)
      const otherId = 'research-TrailingPercent'
      bundle.selectedMethod = 'FixedPercent' // The inspected row is independent of the follow-up source.
      if (variant.startsWith('legacy')) {
        bundle.schemaVersion = 'rust-backtest-auto-comparison-' + variant.split(' ')[1]
        bundle.holdout.method = 'TrailingPercent'
        bundle.nextPeriod.report.final_selection.selected_parameters.params.sl_tp_method = 'TrailingPercent'
        delete bundle.holdout.sourceResearchJobId
        delete bundle.monteCarlo.sourceResearchJobId
        delete bundle.nextPeriod.sourceResearchJobId
      } else if (variant === 'other holdout job') bundle.holdout.sourceResearchJobId = otherId
      else if (variant === 'other Monte Carlo source') bundle.monteCarlo.sourceResearchJobId = otherId
      else bundle.nextPeriod.sourceResearchJobId = otherId
      Object.assign(bundle.holdout, { pnl: 1500, trades: 50 })
      const input = wrapper.get('input[type=file]')
      Object.defineProperty(input.element, 'files', { value: [{ name: 'comparison.json', text: async () => JSON.stringify(bundle) }] })
      await input.trigger('change')
      await flushPromises()
      expect(wrapper.get('[aria-label="Research assessment"]').text()).toContain('Historical comparison')
      wrapper.unmount()

      const restored = await mountOptimizer()
      await flushPromises()
      expect(restored.get('[aria-label="Research assessment"]').text()).toContain('Insufficient evidence')
      expect(restored.text()).not.toContain('Untouched final period ·')
      expect(restored.text()).not.toContain('Automatic Monte Carlo ·')
      expect(restored.text()).not.toContain('Inspect latest setup in Backtest')
      expect(sessionStorage.getItem('monte-carlo-report')).toBeNull()
      expect(JSON.parse(sessionStorage.getItem('selected-research-candidate')!)).toMatchObject({
        sourceResearchJobId: 'research-FixedPercent', holdoutEvidence: null,
      })
      await restored.findAll('button').find(button => button.text() === 'Export comparison')!.trigger('click')
      expect(mocks.downloadResearchReport.mock.calls[0]?.[0]).toEqual(bundle)
      expect(JSON.parse(sessionStorage.getItem(cacheKey)!)).toEqual(bundle)
      expect(mocks.createResearchJob).toHaveBeenCalledTimes(6)
      expect(mocks.createMonteCarloJob).toHaveBeenCalledOnce()
      restored.unmount()
    })

  it('keeps the incumbent when all four adequately sampled methods lose the comparison', async () => {
    const normal = mocks.getResearchReport.getMockImplementation()!
    mocks.getResearchReport.mockImplementation(async (id) => {
      const envelope = await normal(id)
      const walk = envelope.report.walk_forward
      walk.compounded_out_of_sample_net_profit = 200
      walk.total_validation_trades = 40
      walk.profitable_windows = 1
      for (const w of walk.windows) w.validation_summary.pnl_total = w.window_index === 0 ? 350 : -50
      return envelope
    })
    const wrapper = await runComparison()
    const assessment = wrapper.get('[aria-label="Research assessment"]').text()
    expect(assessment).toContain('Keep existing setup')
    expect(assessment).toContain('1/4 windows')
    expect(mocks.createResearchJob).toHaveBeenCalledTimes(4)
    expect(mocks.createMonteCarloJob).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('uses pre-window indicator history for short validation periods', async () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/optimize', component: OptimizeView }] })
    await router.push('/optimize')
    await router.isReady()
    const wrapper = mount(OptimizeView, { global: { plugins: [router], stubs: { FieldTooltip: true } } })
    await wrapper.get('#train-days').setValue('20')
    await wrapper.get('#validate-days').setValue('1')
    await wrapper.get('#step-days').setValue('1')
    await wrapper.get('.research-column:nth-child(2) button.research-primary').trigger('click')
    await flushPromises()

    expect(mocks.createResearchJob.mock.calls[0]?.[0].plan.walk_forward.validation_bars).toBe(24)
    expect(mocks.createResearchJob.mock.calls[4]?.[0].plan.first_trade_bar).toBe(1976)
    wrapper.unmount()
  })

  it('shows per-method failures even when none produces a report', async () => {
    mocks.createResearchJob.mockRejectedValue(new Error('Native failure'))
    const wrapper = await runComparison()

    expect(mocks.createResearchJob).toHaveBeenCalledTimes(4)
    expect(wrapper.text()).toContain('Risk-based failed: Native failure')
    expect(wrapper.text()).toContain('Combined failed: Native failure')
    wrapper.unmount()
  })

  it('rebuilds the ranking and reference, keeping verified holdout separate from unverifiable risk', async () => {
    const first = await runComparison()
    const bundle = JSON.parse(sessionStorage.getItem('auto-research-comparison')!)
    first.unmount()
    bundle.families.reverse()
    const winner = bundle.families.find((f: { method: string }) => f.method === 'FixedPercent')
    winner.evidence.oosPnl = 2345678
    winner.envelope.report.walk_forward.compounded_out_of_sample_net_profit = 2345678
    bundle.holdout.incumbentPnl = 999999
    sessionStorage.setItem('auto-research-comparison', JSON.stringify(bundle))
    const restored = await mountOptimizer()
    await flushPromises()
    expect(restored.text()).toContain('Untouched final period')
    expect(restored.text()).toContain('existing setup 500 USDT')
    expect(restored.text()).not.toContain('2,345,678')
    expect(restored.text()).toContain('risk could not be verified')
    expect(restored.text()).not.toContain('Automatic Monte Carlo ·')
    expect(JSON.parse(sessionStorage.getItem('auto-research-comparison')!)).toEqual(bundle)
    restored.unmount()
  })

  it('opens the archived simulation for the challenger after inspecting a different method', async () => {
    const first = await runComparison()
    first.unmount()
    const bundle = JSON.parse(sessionStorage.getItem('auto-research-comparison')!)
    bundle.families.reverse()
    bundle.selectedMethod = 'RiskBased'
    bundle.monteCarlo.lossProbability = 0.99
    sessionStorage.setItem('auto-research-comparison', JSON.stringify(bundle))
    sessionStorage.removeItem('monte-carlo-report')
    const verify = mocks.verifyHoldout.getMockImplementation()!
    const archived = await mocks.getResearchReport('monte')
    mocks.verifyHoldout.mockImplementationOnce(async request => ({
      ...await verify(request), riskStatus: 'verified', monteCarloReport: archived,
    }))
    const restored = await mountOptimizer()
    await flushPromises()
    expect(restored.text()).toContain('simulated loss share 10.0%')
    await restored.get('.auto-results-table tbody tr').trigger('click')
    const selection = () => JSON.parse(sessionStorage.getItem('selected-research-candidate')!)
    expect(selection().sourceResearchJobId).toBe('research-TrailingPercent')
    const button = restored.findAll('button').find(b => b.text() === 'View Monte Carlo')!
    await button.trigger('click')
    await flushPromises()
    expect(selection()).toMatchObject({
      sourceResearchJobId: 'research-FixedPercent', holdoutEvidence: { jobId: 'holdout' },
      candidate: archived.reproducibility.candidate,
    })
    expect(JSON.parse(sessionStorage.getItem('monte-carlo-report')!)).toEqual(archived)
    expect(mocks.createResearchJob).toHaveBeenCalledTimes(6)
    expect(mocks.createMonteCarloJob).toHaveBeenCalledOnce()
    restored.unmount()
  })

  it('does not let a delayed verification overwrite a more recent import', async () => {
    const first = await runComparison()
    first.unmount()
    const bundle = JSON.parse(sessionStorage.getItem('auto-research-comparison')!)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const verify = mocks.verifyHoldout.getMockImplementation()!
    mocks.verifyHoldout.mockImplementationOnce(async request => {
      await pending
      return verify(request)
    })
    const restored = await mountOptimizer()
    await flushPromises()
    expect(mocks.verifyHoldout).toHaveBeenCalledOnce()
    bundle.schemaVersion = 'rust-backtest-auto-comparison-v2'
    const input = restored.get('input[type=file]')
    Object.defineProperty(input.element, 'files', { value: [{ name: 'prior.json', text: async () => JSON.stringify(bundle) }] })
    await input.trigger('change')
    await flushPromises()
    expect(restored.text()).toContain('Historical comparison')
    release()
    await flushPromises()
    expect(restored.text()).not.toContain('Untouched final period')
    expect(JSON.parse(sessionStorage.getItem('auto-research-comparison')!)).toEqual(bundle)
    restored.unmount()
  })

  it('excludes contradictory market metadata and keeps the warning after reload', async () => {
    const first = await runComparison()
    const bundle = JSON.parse(sessionStorage.getItem('auto-research-comparison')!)
    first.unmount()
    bundle.market.symbol = 'BTCUSDT'
    sessionStorage.setItem('auto-research-comparison', JSON.stringify(bundle))
    for (let i = 0; i < 2; i++) {
      const restored = await mountOptimizer()
      await flushPromises()
      expect(restored.text()).toContain('Historical comparison')
      expect(restored.text()).not.toContain('Untouched final period')
      expect(restored.text()).not.toContain('Inspect latest setup')
      expect(JSON.parse(sessionStorage.getItem('selected-research-candidate')!).dataset.symbol).toBe('SOLUSDT')
      restored.unmount()
    }
  })

  it('blocks import during a running comparison, including direct file events', async () => {
    const wrapper = await mountOptimizer()
    const input = wrapper.get('input[type=file]')
    const text = vi.fn()
    Object.defineProperty(input.element, 'files', { value: [{ name: 'old.json', text }] })
    let release!: () => void
    mocks.fetchBinanceKlines.mockReturnValueOnce(new Promise(resolve => { release = () => resolve([]) }))
    await wrapper.get('.research-column:nth-child(2) button.research-primary').trigger('click')
    await input.trigger('change')
    expect(text).not.toHaveBeenCalled()
    release()
    await flushPromises()
    wrapper.unmount()
  })
})
