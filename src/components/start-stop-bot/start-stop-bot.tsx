import { useStore } from '@nanostores/react'

import { botEnabledAtom, isAddressZeroAtom, paperModeAtom } from '~/lib/atoms'
import { startBot } from '~/lib/start-bot'

export default function StartStopBot() {
  const botEnabled = useStore(botEnabledAtom)
  const isAddressZero = useStore(isAddressZeroAtom)
  const paper = useStore(paperModeAtom) === 'true'

  return (
    <button
      className="btn-primary btn w-full"
      onClick={() => {
        if (botEnabled) {
          botEnabledAtom.set(false)
        } else {
          botEnabledAtom.set(true)
          startBot()
        }
      }}
      disabled={!paper && isAddressZero}
    >
      {botEnabled ? 'Stop' : paper ? 'Start (paper)' : 'Start (REAL MONEY)'}
    </button>
  )
}
