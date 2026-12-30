import { useEffect } from 'react'

import Backtest from '~/components/backtest/backtest'
import ChangeSettings from '~/components/change-settings/change-settings'
import ManualPreview from '~/components/manual-preview/manual-preview'
import Stats from '~/components/stats/stats'

import StartStopBot from './components/start-stop-bot/start-stop-bot'
import { startAutomaticClaimMonitor } from '~/lib/claim-monitor'

export default function App() {
  useEffect(() => startAutomaticClaimMonitor(), [])

  return (
    <main className="mx-auto max-w-xl space-y-4 p-4">
      <ManualPreview />

      <Backtest />

      <Stats />

      <StartStopBot />

      <ChangeSettings />

      <a
        className="fixed bottom-2 right-2 rounded bg-base-100 px-1 pt-1 underline"
        target="_blank"
        href="https://github.com/modagavr"
        rel="noreferrer"
      >
        v1.1.1 — security and backtest update
      </a>
    </main>
  )
}
