import { persistentAtom } from '@nanostores/persistent'
import { constants, Wallet } from 'ethers'
import { atom, computed } from 'nanostores'
import { Address } from 'wagmi'

import type { BetRecord } from './strategy'

export const botEnabledAtom = atom(false)

export const betAmountAtom = persistentAtom<`${number}`>('betAmount', '0.01')

export type WalletType = 'walletconnect' | 'privatekey'

// Only the encrypted ethers keystore is persisted. The decrypted Wallet exists
// in memory for this page session and is never written to browser storage.
export const encryptedWalletKeystoreAtom = persistentAtom<string>(
  'encryptedWalletKeystore',
  ''
)
export const unlockedWalletAtom = atom<Wallet | null>(null)
export const legacyPlaintextKeyAtom = atom('')
export const legacyPlaintextKeyRemovedAtom = atom(false)

// Move the old unencrypted privateKey into page memory so the user can
// immediately encrypt it with a new password, then remove its raw storage copy.
if (typeof window !== 'undefined') {
  try {
    const legacyKey = window.localStorage.getItem('privateKey')
    if (legacyKey) {
      // Move the old raw value into page memory first, then remove its
      // unencrypted browser-storage copy. The wallet dialog can encrypt it.
      legacyPlaintextKeyAtom.set(legacyKey)
      window.localStorage.removeItem('privateKey')
      legacyPlaintextKeyRemovedAtom.set(true)
    }
  } catch {
    // Storage may be disabled by the browser; no private key is read or restored.
  }
}

export const walletTypeAtom = persistentAtom<WalletType>(
  'walletType',
  'walletconnect'
)

// Address reported by the WalletConnect session. Never persisted here.
export const walletConnectAddressAtom = atom('')

export const walletConnectProjectIdAtom = persistentAtom<string>(
  'wcProjectId',
  import.meta.env.VITE_WC_PROJECT_ID ?? ''
)

// Paper mode is the default: no transaction is ever sent while it is 'true'.
export const paperModeAtom = persistentAtom<'true' | 'false'>(
  'paperMode',
  'true'
)

export const minPayoutAtom = persistentAtom<string>('minPayout', '1.8')
export const minScoreAtom = persistentAtom<string>('minScore', '0.25')
const storedMinScore = Number(minScoreAtom.get())
// The previous app default was 0.20. Migrate that default to the stricter
// 0.25 setting; users can still choose another value in Strategy and Risk.
if (minScoreAtom.get() === '0.2' || !Number.isFinite(storedMinScore) || storedMinScore < 0.1 || storedMinScore > 0.7) {
  minScoreAtom.set('0.25')
}
export const dailyLossLimitAtom = persistentAtom<string>(
  'dailyLossLimit',
  '0.03'
)
export const maxLossStreakAtom = persistentAtom<string>('maxLossStreak', '3')

// Live-money entries stay blocked until the current model version and score
// threshold pass a strict chronological holdout test.
export const BACKTEST_MODEL_VERSION = '1.2.0'
export const backtestGatePassedAtom = persistentAtom<'true' | 'false'>(
  'backtestGatePassed',
  'false'
)
export const backtestGateMinScoreAtom = persistentAtom<string>(
  'backtestGateMinScore',
  ''
)
export const backtestGateModelVersionAtom = persistentAtom<string>(
  'backtestGateModelVersion',
  ''
)

export const historyAtom = persistentAtom<BetRecord[]>('betHistory', [], {
  encode: JSON.stringify,
  decode: (value) => {
    try {
      return JSON.parse(value) as BetRecord[]
    } catch {
      return []
    }
  }
})

export const addressAtom = computed(
  [walletTypeAtom, unlockedWalletAtom, walletConnectAddressAtom],
  (walletType, unlockedWallet, walletConnectAddress) => {
    if (walletType === 'walletconnect') {
      return (walletConnectAddress || constants.AddressZero) as Address
    }

    return (unlockedWallet?.address ?? constants.AddressZero) as Address
  }
)

export const isAddressZeroAtom = computed(
  addressAtom,
  (address) => address === constants.AddressZero
)
