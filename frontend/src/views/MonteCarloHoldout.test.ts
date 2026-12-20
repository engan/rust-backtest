import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { KeepAlive, defineComponent, h } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import MonteCarloView from './MonteCarloView.vue'

const distribution = { minimum: -1000, p05: -900, p50: 300, mean: 300, p95: 1000, maximum: 1500 }

afterEach(() => vi.restoreAllMocks())
const context = { dataset: { symbol: 'SOLUSDT', timeframe: '1h' }, initialCapital: 10000 }
beforeEach(() => {
  sessionStorage.clear()
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    const request = JSON.parse(String(init?.body))
    return Response.json({ status: 'verified', holdoutEvidence: request.holdoutEvidence,
      riskStatus: 'verified', monteCarloReport: JSON.parse(sessionStorage.getItem('monte-carlo-report') ?? 'null') })
  })
})

describe('Monte Carlo final holdout context', () => {
  it('does not attach the currently selected holdout to an imported report from another research job', async () => {
    const candidate = { strategy: 'ema_vwap', params: { ema_length: 80 } }
    sessionStorage.setItem('selected-research-candidate', JSON.stringify({
      ...context, sourceResearchJobId: 'research-A', candidate, description: 'EMA 80', fixedCandidateScope: 'research_period',
      holdoutEvidence: { jobId: 'holdout-A', trades: 26, pnl: -460, drawdown: 8, profitFactor: 0.8 },
    }))
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/monte-carlo', component: MonteCarloView }] })
    await router.push('/monte-carlo')
    const wrapper = mount(defineComponent({ render: () => h(KeepAlive, null, h(MonteCarloView)) }),
      { global: { plugins: [router], stubs: { FieldTooltip: true } } })
    await flushPromises()
    expect(wrapper.text()).toContain('Untouched final holdout')
    const imported = {
      job: { id: 'monte-B' }, reproducibility: { ...context, sourceResearchJobId: 'research-B', candidate, fixedCandidateScope: 'research_period' },
      report: { monte_carlo: { net_profit: distribution, max_drawdown_percent: distribution, source_trades: 40 } },
    }
    const input = wrapper.get('input[type=file]')
    Object.defineProperty(input.element, 'files', { value: [{ name: 'monte-B.json', text: async () => JSON.stringify(imported) }] })
    await input.trigger('change')
    await flushPromises()
    expect(JSON.parse(sessionStorage.getItem('selected-research-candidate')!)).toMatchObject({ sourceResearchJobId: 'research-B', holdoutEvidence: null })
    expect(wrapper.text()).not.toContain('Untouched final holdout')
    wrapper.unmount()
  })

  it.each([
    { holdout: true, median: 300, loss: 0.1, verdict: 'Final holdout did not confirm the setup' },
    { holdout: false, median: -601, loss: 0.65, verdict: 'Unfavorable simulated outcome' },
    { holdout: false, median: 250, loss: 0.44, verdict: 'Substantial simulated loss risk' },
  ])('keeps the assessment consistent: $verdict', async ({ holdout, median, loss, verdict }) => {
    const candidate = { strategy: 'sma_crossover', params: { fast_period: 10, slow_period: 73 } }
    sessionStorage.setItem('selected-research-candidate', JSON.stringify({
      sourceResearchJobId: 'research-1', candidate, description: 'SMA 10 / 73',
      strategy: 'SMA Crossover', fixedCandidateScope: 'research_period',
      dataset: { symbol: 'SOLUSDT', timeframe: '1h' }, initialCapital: 10000,
    }))
    sessionStorage.setItem('monte-carlo-report', JSON.stringify({
      job: { id: 'monte-1' },
      reproducibility: {
        ...context, sourceResearchJobId: 'research-1', candidate, fixedCandidateScope: 'research_period',
        holdoutEvidence: holdout ? { jobId: 'holdout-1', trades: 26, pnl: -460, drawdown: 8, profitFactor: 0.8 } : null,
      },
      report: {
        monte_carlo: {
          simulations: 1000, source_trades: 49, probability_of_loss: loss, probability_of_ruin: 0,
          net_profit: { ...distribution, p50: median }, max_drawdown_percent: { minimum: 1, p05: 2, p50: 7, mean: 8, p95: 19.6, maximum: 30 },
        },
        evidence: { primary: 'walk_forward_oos', minimum_source_trades: 30, walk_forward_windows: 2 },
      },
    }))
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/monte-carlo', component: MonteCarloView }] })
    await router.push('/monte-carlo')
    await router.isReady()
    const host = defineComponent({ render: () => h(KeepAlive, null, h(MonteCarloView)) })
    const wrapper = mount(host, { global: { plugins: [router], stubs: { FieldTooltip: true } } })
    await flushPromises()

    if (holdout) expect(wrapper.text()).toContain('Untouched final holdout · 26 trades · -460 USDT')
    expect(wrapper.text()).toContain(verdict)
    expect(wrapper.find('.verdict--warning').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('Favorable under these assumptions')
    expect(wrapper.text()).toContain('Selected candidate, research period')
  })

  it('clears explicit null, partial distributions and stale file reads even for the same candidate', async () => {
    const candidate = { strategy: 'ema_vwap', params: { ema_length: 80 } }
    const meta = { ...context, candidate, sourceResearchJobId: 'research-A', fixedCandidateScope: 'research_period' }
    sessionStorage.setItem('selected-research-candidate', JSON.stringify({ ...meta,
      holdoutEvidence: { jobId: 'final', trades: 36, pnl: 60, drawdown: 2, profitFactor: 1.1 } }))
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/monte-carlo', component: MonteCarloView }] })
    await router.push('/monte-carlo')
    const wrapper = mount(defineComponent({ render: () => h(KeepAlive, null, h(MonteCarloView)) }),
      { global: { plugins: [router], stubs: { FieldTooltip: true } } })
    await flushPromises()
    const data = { job: { id: 'mc-A' }, reproducibility: { ...meta, holdoutEvidence: null }, report: {
      evidence: { primary: 'walk_forward_oos' }, monte_carlo: { simulations: 1000, source_trades: 49,
        probability_of_loss: 0.1, probability_of_ruin: 0, net_profit: { ...distribution, p50: 31337, p95: 32000, maximum: 33000 },
        max_drawdown_percent: { minimum: 0, p05: 1, p50: 2, p95: 3, mean: 2, maximum: 4 } } } }
    const load = async (text: () => Promise<string>) => {
      const input = wrapper.get('input[type=file]')
      Object.defineProperty(input.element, 'files', { configurable: true, value: [{ name: 'input.json', text }] })
      await input.trigger('change')
      await flushPromises()
    }
    const original = JSON.stringify(data)
    await load(async () => original)
    expect(wrapper.text()).toContain('31,337')
    expect(wrapper.text()).not.toContain('Untouched final holdout')
    let release!: (s: string) => void
    await load(() => new Promise(resolve => { release = resolve }))
    Reflect.deleteProperty(data.report.monte_carlo.net_profit, 'p50')
    await load(async () => JSON.stringify(data))
    release(original)
    await flushPromises()
    expect(wrapper.text()).not.toContain('31,337')
    expect(wrapper.text()).toContain('Incomplete or invalid simulation')
    expect(wrapper.text()).not.toContain('Favorable under these assumptions')
    expect(JSON.parse(sessionStorage.getItem('selected-research-candidate')!).holdoutEvidence).toBeNull()
    wrapper.unmount()
  })
})
