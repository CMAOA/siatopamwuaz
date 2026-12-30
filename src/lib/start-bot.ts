import { toast } from 'react-hot-toast'

import { addressAtom, botEnabledAtom, paperModeAtom } from './atoms'
import { checkAndBet, RiskLimitReached } from './check-and-bet'
import { settlePendingBets } from './history'
import { notify } from './notify'
import { sleep } from './utils'

const TICK_MS = 4000

// Changing wallet or mode always stops the bot; the user restarts on purpose.
addressAtom.listen(() => botEnabledAtom.set(false))
paperModeAtom.listen(() => botEnabledAtom.set(false))

// Prevents two loops after a quick Stop and Start.
let generation = 0

const announce = (message: string) => {
  toast.success(message)
  notify(message)
}

export const startBot = async () => {
  const myGeneration = ++generation

  while (botEnabledAtom.get() && myGeneration === generation) {
    // Settlement and placing a new bet are isolated from each other. Reward
    // claims run in their own app-level monitor and are not blocked by a
    // transient market-data error or by the betting loop being stopped.
    try {
      await settlePendingBets()
    } catch (e) {
      const error = e as { error?: { reason?: string }; message?: string }
      toast(error.error?.reason ?? error.message?.slice(0, 160) ?? 'Settlement check failed.', {
        id: 'settlement-error'
      })
      console.error('Could not settle local bet history.', e)
    }

    try {
      const betMessage = await checkAndBet()
      if (betMessage) announce(betMessage)
    } catch (e) {
      if (e instanceof RiskLimitReached) {
        botEnabledAtom.set(false)
        toast(e.message, { duration: 15000 })
        notify(e.message)
        break
      }

      const error = e as { error?: { reason?: string }; message?: string }
      toast(error.error?.reason ?? error.message?.slice(0, 160) ?? 'Bet check failed.', {
        id: 'bot-error'
      })
      console.error('Automated bet check failed.', e)
    }

    await sleep(TICK_MS)
  }
}
