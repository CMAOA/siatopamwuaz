import { toast } from 'react-hot-toast'

import { addressAtom, isAddressZeroAtom, paperModeAtom } from './atoms'
import { checkAndClaim } from './check-and-claim'
import { settlePendingBets } from './history'
import { notify } from './notify'

const CLAIM_CHECK_EVERY_MS = 30_000
const ERROR_RETRY_DELAY_MS = 60_000
let claimCheckInProgress = false

// Reward claiming is deliberately independent from the betting loop. It keeps
// checking while the app is open even if the user stopped betting or hit a risk
// limit. It never runs in paper mode and it needs an active, unlocked signer.
export const startAutomaticClaimMonitor = () => {
  let stopped = false
  let retryAfter = 0

  const run = async () => {
    if (
      stopped ||
      claimCheckInProgress ||
      paperModeAtom.get() === 'true' ||
      isAddressZeroAtom.get() ||
      Date.now() < retryAfter
    ) return

    claimCheckInProgress = true
    try {
      // Refresh local outcomes first so older unclaimed wins in the local
      // history are included, not just the most recent five on-chain rounds.
      try {
        await settlePendingBets()
      } catch (error) {
        console.warn('Could not refresh local round outcomes before auto-claim.', error)
      }
      const message = await checkAndClaim()
      if (message) {
        toast.success(message)
        notify(message)
      }
      retryAfter = 0
    } catch (error) {
      retryAfter = Date.now() + ERROR_RETRY_DELAY_MS
      const message = (error as { message?: string }).message ?? 'Automatic reward claim failed.'
      toast(message.slice(0, 180), { id: 'automatic-claim-monitor-error' })
      console.error('Automatic reward claim monitor failed.', error)
    } finally {
      claimCheckInProgress = false
    }
  }

  const interval = setInterval(() => { void run() }, CLAIM_CHECK_EVERY_MS)
  const stopPaperListener = paperModeAtom.listen(() => { void run() })
  const stopAddressListener = addressAtom.listen(() => { void run() })
  void run()

  return () => {
    stopped = true
    clearInterval(interval)
    stopPaperListener()
    stopAddressListener()
  }
}
