import { Dialog } from '@headlessui/react'
import { useStore } from '@nanostores/react'
import { WritableAtom } from 'nanostores'
import { useState } from 'react'

import {
  betAmountAtom,
  dailyLossLimitAtom,
  isAddressZeroAtom,
  maxLossStreakAtom,
  minPayoutAtom,
  minScoreAtom,
  paperModeAtom
} from '~/lib/atoms'

import WalletDialog from './wallet-dialog'

const FIELDS: Array<{
  label: string
  atom: WritableAtom<string>
  min: number
  max: number
  step: number
}> = [
  {
    label: 'Bet amount (BNB)',
    atom: betAmountAtom as unknown as WritableAtom<string>,
    min: 0.001,
    max: 100,
    step: 0.001
  },
  {
    label: 'Daily loss limit (BNB)',
    atom: dailyLossLimitAtom,
    min: 0.001,
    max: 1000,
    step: 0.001
  },
  {
    label: 'Stop after losses in a row',
    atom: maxLossStreakAtom,
    min: 1,
    max: 100,
    step: 1
  },
  {
    label: 'Minimum payout (x)',
    atom: minPayoutAtom,
    min: 1,
    max: 10,
    step: 0.05
  },
  {
    label: 'Minimum market-score threshold (0.10 to 0.70)',
    atom: minScoreAtom,
    min: 0.1,
    max: 0.7,
    step: 0.05
  }
]

function NumberField({ field }: { field: (typeof FIELDS)[number] }) {
  const value = useStore(field.atom)
  const [draft, setDraft] = useState(value)

  return (
    <label className="mt-3 flex items-center justify-between gap-3">
      <span className="text-sm">{field.label}</span>
      <input
        type="number"
        className="input-bordered input input-sm w-28"
        min={field.min}
        max={field.max}
        step={field.step}
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value)
          const number = Number(e.target.value)
          if (
            e.target.value !== '' &&
            number >= field.min &&
            number <= field.max
          ) {
            field.atom.set(`${number}`)
          }
        }}
        onBlur={() => setDraft(field.atom.get())}
      />
    </label>
  )
}

export default function ChangeSettings() {
  const isAddressZero = useStore(isAddressZeroAtom)
  const paper = useStore(paperModeAtom) === 'true'

  const [isWalletOpen, setIsWalletOpen] = useState(false)
  const [isSettingsOpen, setIsSettingsOpen] = useState(false)

  return (
    <>
      <div className="btn-group w-full">
        <button
          className="btn-primary btn-sm btn w-1/2"
          onClick={() => setIsWalletOpen(true)}
        >
          {isAddressZero ? 'Connect Wallet' : 'Wallet'}
        </button>

        <button
          className="btn-outline btn-primary btn-sm btn w-1/2"
          onClick={() => setIsSettingsOpen(true)}
        >
          Strategy and Risk
        </button>
      </div>

      <label className="flex cursor-pointer items-center justify-between">
        <span>Paper mode (no real money)</span>
        <input
          type="checkbox"
          className="toggle-primary toggle"
          checked={paper}
          onChange={(e) => {
            if (e.target.checked) {
              paperModeAtom.set('true')
              return
            }
            const confirmed = window.confirm(
              'Turn off Paper mode? This enables on-chain reward claims and may allow real-money bets only after the strict backtest gate passes. Use a separate wallet with a small balance.'
            )
            if (confirmed) paperModeAtom.set('false')
          }}
        />
      </label>

      <WalletDialog open={isWalletOpen} onClose={() => setIsWalletOpen(false)} />

      <Dialog
        open={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        className="relative z-50"
      >
        <div className="fixed inset-0 bg-black/30" aria-hidden="true" />

        <div className="fixed inset-0 flex items-center justify-center p-4">
          <Dialog.Panel className="modal-box">
            <h3 className="text-lg font-bold">Strategy and Risk</h3>
            {FIELDS.map((field) => (
              <NumberField key={field.label} field={field} />
            ))}
            <div className="modal-action">
              <button
                className="btn-primary btn w-full"
                onClick={() => setIsSettingsOpen(false)}
              >
                Done
              </button>
            </div>
          </Dialog.Panel>
        </div>
      </Dialog>
    </>
  )
}
