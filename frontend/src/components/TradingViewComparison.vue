<script setup lang="ts">
import { computed, ref } from 'vue'
import type { BacktestAnalysisSnapshot } from '@/services/backtestReport'
import { autoMethodLabel, type AutoStopMethod } from '@/services/autoResearch'
import { compareTradingViewTrades, readTradingViewCsv } from '@/services/tradingViewComparison'

const props = defineProps<{ run: BacktestAnalysisSnapshot }>()
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
const sourceLabels = { existing: 'Existing setup', candidate: 'Selected candidate', latest: 'Latest setup' }
const method = computed(() => autoMethodLabel(props.run.parameters.sl_tp_method as AutoStopMethod) ?? 'Unknown method')
const timeZone = ref('Europe/Oslo')
const zones = [...new Set(['Europe/Oslo', 'UTC', Intl.DateTimeFormat().resolvedOptions().timeZone])]
const rows = ref<ReturnType<typeof readTradingViewCsv>>([])
const fileName = ref('')
const fileError = ref('')
const loading = ref(false)
const input = ref<HTMLInputElement | null>(null)
let readId = 0
function clearFile() {
  readId++
  rows.value = []
  fileName.value = ''
  fileError.value = ''
  loading.value = false
  if (input.value) input.value.value = ''
}
async function load(file?: File) {
  if (!file) return
  clearFile()
  const id = readId
  fileName.value = file.name
  loading.value = true
  try {
    const csv = await file.text()
    if (id === readId) rows.value = readTradingViewCsv(csv)
  } catch (error) {
    if (id === readId) fileError.value = error instanceof Error ? error.message : 'Could not read the CSV.'
  } finally {
    if (id === readId) loading.value = false
  }
}
const comparison = computed(() => {
  if (!rows.value.length) return {}
  try {
    if (!timeZone.value.trim()) throw new RangeError()
    return { result: compareTradingViewTrades(rows.value, props.run.results.trade_log, timeZone.value.trim()) }
  } catch (error) {
    if (error instanceof RangeError) return { error: 'Enter a valid export time zone, such as Europe/Oslo or UTC.' }
    throw error
  }
})
</script>

<template>
  <section class="research-card tv-comparison" aria-label="TradingView comparison">
    <h2 class="research-card-title">TradingView comparison</h2>
    <div class="comparison-body">
      <p><strong>{{ run.source ? sourceLabels[run.source] : 'Manual Backtest' }}</strong> · {{ run.strategyLabel }} · {{ method }} · BINANCE:{{ run.market.symbol }} · {{ run.market.timeframe }}</p>
      <dl>
        <div><dt>Bars used</dt><dd>{{ run.candleRange?.count ?? 'Unknown' }} <small v-if="run.candleRange && run.candleRange.count !== run.market.dataLimit">({{ run.market.dataLimit }} requested)</small></dd></div>
        <div><dt>First bar open (UTC)</dt><dd>{{ run.candleRange ? utc(run.candleRange.firstOpenMs) : 'Unknown' }}</dd></div>
        <div><dt>Last bar open (UTC)</dt><dd>{{ run.candleRange ? utc(run.candleRange.lastOpenMs) : 'Unknown' }}</dd></div>
        <div><dt>End before (UTC, exclusive)</dt><dd>{{ run.market.endBeforeUtc?.replace('T', ' ').replace(/Z$/, '') || 'Latest at run time' }}</dd></div>
      </dl>
      <details>
        <summary>Compare TradingView trade CSV</summary>
        <div class="import-controls" @dragover.prevent @drop.prevent="load($event.dataTransfer?.files[0])">
          <label>List of trades CSV <input ref="input" type="file" accept=".csv,text/csv" @change="load(($event.target as HTMLInputElement).files?.[0])"></label>
          <label>Export time zone <input v-model="timeZone" type="text" list="export-time-zones" spellcheck="false"></label>
          <datalist id="export-time-zones"><option v-for="zone in zones" :key="zone" :value="zone" /></datalist>
          <small>Choose or drop the English List of trades export here. Set the time zone used in its timestamps.</small>
        </div>
        <div v-if="fileName" class="file-info"><span>{{ fileName }}</span><button class="research-secondary" type="button" @click="clearFile">Clear CSV</button></div>
        <div aria-live="polite">
          <p v-if="loading">Reading CSV…</p>
          <p v-else-if="fileError || comparison.error" class="metric-negative">{{ fileError || comparison.error }}</p>
          <template v-else-if="comparison.result">
            <template v-if="comparison.result.first">
              <p><strong>First difference · Trade #{{ comparison.result.first.id }} · {{ comparison.result.first.order }}</strong> · {{ comparison.result.checked }} earlier events matched.</p>
              <div class="table-wrap"><table>
                <thead><tr><th>Field</th><th>TradingView</th><th>Backtest</th></tr></thead>
                <tbody><tr v-for="row in comparison.result.first.rows" :key="row.field" :class="{ difference: row.differs }">
                  <th scope="row">{{ row.field }}<span v-if="row.differs"> ≠</span></th><td>{{ row.tv }}</td><td>{{ row.rust }}</td>
                </tr></tbody>
              </table></div>
            </template>
            <p v-else class="metric-positive"><strong>{{ comparison.result.checked === 1 ? 'The trade event matches.' : 'All ' + comparison.result.checked + ' trade events match.' }}</strong></p>
            <small>Checks direction, time, signal, fill price, quantity and closed net P&amp;L when present. Entries and exits are counted separately.</small>
          </template>
        </div>
      </details>
    </div>
  </section>
</template>

<style scoped>
.comparison-body { padding: .7rem 1rem; display: grid; gap: .6rem; }
p, dl, dd { margin: 0; }
dl { display: flex; flex-wrap: wrap; gap: .5rem 1.25rem; }
dt, small { color: var(--text-secondary, #acc0cf); font-size: .82rem; }
dd, td { font-variant-numeric: tabular-nums; }
summary { cursor: pointer; color: var(--accent, #58b6ff); }
.import-controls { display: flex; align-items: end; flex-wrap: wrap; gap: .55rem 1rem; border: 1px dashed #405b6c; border-radius: 5px; padding: .7rem; margin-block: .6rem; }
.import-controls label { display: grid; gap: .25rem; max-width: 100%; }
input { max-width: 100%; color: inherit; }
input[type=text] { background: #102531; border: 1px solid #405b6c; border-radius: 4px; padding: .4rem; }
.file-info { display: flex; align-items: center; flex-wrap: wrap; gap: .6rem; margin-block: .5rem; overflow-wrap: anywhere; }
.table-wrap { overflow-x: auto; }
table { width: 100%; text-align: left; border-collapse: collapse; margin-block: .5rem; }
th, td { padding: .3rem .5rem; border-bottom: 1px solid #334856; }
.difference { background: #342830; color: #ffbfd0; }
</style>
