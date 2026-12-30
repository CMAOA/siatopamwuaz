import { useState } from 'react'

import { previewNextBet } from '~/lib/preview-next-bet'

type Preview = Awaited<ReturnType<typeof previewNextBet>>

function Arrow({ up }: { up: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={`mx-auto h-28 w-28 fill-current ${
        up ? 'text-green-500' : 'text-red-500'
      }`}
      aria-hidden="true"
    >
      <path
        d={
          up
            ? 'M12 2 2 12h6v10h8V12h6z'
            : 'M12 22 22 12h-6V2H8v10H2z'
        }
      />
    </svg>
  )
}

export default function ManualPreview() {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const run = async () => {
    setLoading(true)
    setError('')
    setPreview(null)
    try {
      setPreview(await previewNextBet())
    } catch (e) {
      console.error(e)
      setError((e as Error).message?.slice(0, 360) ?? 'Unknown error')
    }
    setLoading(false)
  }

  return (
    <div className="space-y-2 rounded-2xl border border-gray-700 p-4">
      <h2 className="font-bold">Next BNB/USD round direction</h2>

      <button
        className="btn-secondary btn w-full"
        onClick={run}
        disabled={loading}
      >
        {loading ? 'Checking…' : 'Check next round'}
      </button>

      {error && <p className="text-error">Error: {error}</p>}

      {preview && (
        <div className="space-y-2 text-center">
          <Arrow up={preview.direction === 'Bullish'} />
          <p
            className={`text-4xl font-bold ${
              preview.direction === 'Bullish'
                ? 'text-green-500'
                : 'text-red-500'
            }`}
          >
            {preview.direction === 'Bullish' ? 'UP' : 'DOWN'}
          </p>
          <p className="text-xs text-gray-400">
            Server data: {preview.dataSources.length ? preview.dataSources.join(' · ') : 'No provider listed'}
          </p>
          {!preview.oracleFresh && (
            <p className="text-xs text-warning">
              Chainlink is shown as a reference, but its feed did not update within 60 seconds and was excluded from minute-level scoring.
            </p>
          )}
          {preview.dataWarnings.slice(0, 2).map((warning) => (
            <p key={warning} className="text-xs text-gray-500">{warning}</p>
          ))}
        </div>
      )}
    </div>
  )
}
