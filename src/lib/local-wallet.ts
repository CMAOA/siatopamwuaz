import { Wallet } from 'ethers'

import {
  botEnabledAtom,
  encryptedWalletKeystoreAtom,
  unlockedWalletAtom,
  walletTypeAtom
} from './atoms'

const MIN_PASSWORD_LENGTH = 12

const assertEncryptionPassword = (password: string) => {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Use an encryption password with at least ${MIN_PASSWORD_LENGTH} characters.`)
  }
}

export const createAndUnlockLocalWallet = async (
  privateKey: string,
  password: string,
  confirmation: string
) => {
  assertEncryptionPassword(password)
  if (password !== confirmation) {
    throw new Error('The encryption passwords do not match.')
  }

  // The raw private key is used only in this function's memory. Only the
  // encrypted JSON keystore is persisted in local browser storage.
  const wallet = new Wallet(privateKey.trim())
  const encryptedJson = await wallet.encrypt(password)

  // Validate the generated keystore before committing it to local storage.
  const parsed = JSON.parse(encryptedJson) as { crypto?: unknown; Crypto?: unknown }
  if (!parsed.crypto && !parsed.Crypto) {
    throw new Error('Wallet encryption did not produce a valid encrypted keystore.')
  }

  encryptedWalletKeystoreAtom.set(encryptedJson)
  unlockedWalletAtom.set(wallet)
  walletTypeAtom.set('privatekey')
  return wallet.address
}

export const unlockLocalWallet = async (password: string) => {
  const encryptedJson = encryptedWalletKeystoreAtom.get()
  if (!encryptedJson) throw new Error('No encrypted local wallet is stored on this device.')

  const wallet = await Wallet.fromEncryptedJson(encryptedJson, password)
  unlockedWalletAtom.set(wallet)
  walletTypeAtom.set('privatekey')
  return wallet.address
}

export const lockLocalWallet = () => {
  botEnabledAtom.set(false)
  unlockedWalletAtom.set(null)
}

export const deleteLocalWallet = () => {
  botEnabledAtom.set(false)
  unlockedWalletAtom.set(null)
  encryptedWalletKeystoreAtom.set('')
  walletTypeAtom.set('walletconnect')
}
