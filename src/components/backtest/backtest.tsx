import { useState } from 'react'
import { useStore } from '@nanostores/react'

import {
  BACKTEST_MODEL_VERSION,
  backtestGateMinScoreAtom,
  backtestGateModelVersionAtom,
  backtestGatePassedAtom,
  minScoreAtom
} from '~/lib/atoms'
import { runHistoricalBacktest } from '~/lib/market-analysis'
import type {
  BacktestMetrics,
  HistoricalBacktestResult
} from '~/lib/market-analysis'

const percent = (value: number | null) =>
  value === null ? '—' : `${(value * 100).toFixed(1)}%`

function Metric({
  title,
  metrics
}: {
  title: string
  metrics: BacktestMetrics
}) {
  return (
    <div className="rounded-xl border border-gray-700 p-3">
      <p className="text-xs text-gray-400">{title}</p>
      <p className="mt-1 text-2xl font-bold">{percent(metrics.winRate)}</p>
      <p className="text-xs text-gray-400">
        {metrics.wins} wins / {metrics.losses} non-wins · {metrics.samples} samples
      </p>
      <p className="mt-1 text-xs text-gray-500">
        Directional accuracy (ties excluded): {percent(metrics.directionalAccuracy)}
      </p>
      <p className="text-xs text-gray-500">
        95% Wilson lower bound: {percent(metrics.wilsonLower95)}
      </p>
      {metrics.ties > 0 && (
        <p className="text-xs text-gray-500">{metrics.ties} tied rounds counted as non-wins.</p>
      )}
    </div>
  )
}

export default function Backtest() {
  const gatePassed = useStore(backtestGatePassedAtom)
  const gateMinScore = useStore(backtestGateMinScoreAtom)
  const gateModelVersion = useStore(backtestGateModelVersionAtom)
  const currentMinScore = useStore(minScoreAtom)
  const gateIsCurrent =
    gatePassed === 'true' &&
    gateMinScore === currentMinScore &&
    gateModelVersion === BACKTEST_MODEL_VERSION

  const [result, setResult] = useState<HistoricalBacktestResult | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const run = async () => {
    setLoading(true)
    setError('')
    backtestGatePassedAtom.set('false')
    backtestGateMinScoreAtom.set('')
    backtestGateModelVersionAtom.set('')

    try {
      const thresholdAtStart = minScoreAtom.get()
      const report = await runHistoricalBacktest(Number(thresholdAtStart))
      const thresholdUnchanged = minScoreAtom.get() === thresholdAtStart
      const gatePassed =
        thresholdUnchanged &&
        report.roundLookupFailures === 0 &&
        report.missingOrUnsettledRounds === 0 &&
        report.skippedForData === 0 &&
        report.holdoutQualified.samples >= 30 &&
        report.holdoutQualified.wilsonLower95 !== null &&
        report.holdoutQualified.wilsonLower95 >= 0.90

      backtestGatePassedAtom.set(gatePassed ? 'true' : 'false')
      backtestGateMinScoreAtom.set(thresholdAtStart)
      backtestGateModelVersionAtom.set(BACKTEST_MODEL_VERSION)
      setResult(report)
    } catch (e) {
      backtestGatePassedAtom.set('false')
      setError((e as Error).message ?? 'Historical test failed.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <section className="space-y-3 rounded-2xl border border-gray-700 p-4">
      <div>
        <h2 className="font-bold">Historical test — official Pancake outcomes</h2>
        <p className="mt-1 text-xs text-gray-400">
          Replays recent settled rounds. The prediction is generated from candles available 20 seconds before lock, then checked against the contract's actual lock and close prices. A clean run requires no missing candle data and no failed on-chain lookups.
        </p>
      </div>

      <button className="btn-secondary btn w-full" onClick={run} disabled={loading}>
        {loading ? 'Testing historical rounds…' : 'Run historical simulation'}
      </button>

      {error && <p className="text-sm text-error">{error}</p>}

      {result && (
        <div className="space-y-3">
          <div className="rounded-xl border border-gray-700 p-3">
            <p className="font-semibold">Data coverage</p>
            <p className="text-sm">
              {result.evaluatedRounds} evaluated of {result.availableSettledRounds} settled rounds available.
            </p>
            <p className="text-xs text-gray-400">
              {result.skippedForData} rounds skipped because required historical candle data was missing or stale.
              {result.roundLookupFailures} on-chain lookup failures; {result.missingOrUnsettledRounds} requested rounds were missing or unsettled.
            </p>
            <p className="mt-1 text-xs text-gray-500">
              Updated: {new Date(result.generatedAt).toLocaleString()}
            </p>
          </div>

          <div className="rounded-xl border border-gray-700 p-3">
            <p className="font-semibold">
              {gateIsCurrent
                ? 'Real-money test gate passed'
                : 'Real-money betting remains blocked'}
            </p>
            <p className="text-xs text-gray-400">
              To unlock live bets, the last 30% holdout must contain at least 30 qualified rounds, its 95% Wilson lower bound must be at least 90%, and the test must have zero missing candle rows, failed on-chain lookups, or missing/unsettled requested rounds. Any change to the score threshold or model version invalidates the pass.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Metric title="All predictions — full sample" metrics={result.all} />
            <Metric title="Qualified signals — full sample" metrics={result.qualified} />
            <Metric title="All predictions — last 30% holdout" metrics={result.holdoutAll} />
            <Metric title="Qualified signals — holdout" metrics={result.holdoutQualified} />
          </div>

          <div className="rounded-xl border border-gray-700 p-3">
            <p className="font-semibold">Latest evaluated rounds</p>
            <div className="mt-2 overflow-x-auto">
              <table className="table table-xs">
                <thead>
                  <tr>
                    <th>Epoch</th>
                    <th>Prediction</th>
                    <th>Actual</th>
                    <th>Score</th>
                    <th>Qualified</th>
                    <th>Win</th>
                  </tr>
                </thead>
                <tbody>
                  {result.records.slice(0, 20).map((record) => (
                    <tr key={record.epoch}>
                      <td>{record.epoch}</td>
                      <td>{record.direction === 'Bullish' ? 'UP' : 'DOWN'}</td>
                      <td>{record.outcome === 'Tie' ? 'TIE' : record.outcome === 'Bullish' ? 'UP' : 'DOWN'}</td>
                      <td>{record.score.toFixed(3)}</td>
                      <td>{record.qualified ? 'Yes' : 'No'}</td>
                      <td>{record.correct ? 'Yes' : 'No'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <ul className="list-disc space-y-1 pl-5 text-xs text-gray-400">
            {result.notes.map((note) => <li key={note}>{note}</li>)}
          </ul>
          <p className="text-xs text-warning">
            90% is a research target, not a guaranteed result. Do not switch to real-money mode just because a small sample happens to show a high percentage.
          </p>
        </div>
      )}
    </section>
  )
}
