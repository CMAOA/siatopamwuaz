import { JsonRpcProvider } from '@ethersproject/providers'
import { Signer } from 'ethers'
import { BSC_RPC_URL } from './chain'

import { unlockedWalletAtom, walletTypeAtom } from './atoms'
import { getWalletConnectSigner } from './wallet-connect'

// This provider is read-only; signing remains local in the browser or in the
// user's WalletConnect wallet. No private key is sent to a provider or server.
export const readProvider = new JsonRpcProvider(BSC_RPC_URL)

export const createSigner = async (): Promise<Signer> => {
  if (walletTypeAtom.get() === 'walletconnect') {
    return getWalletConnectSigner()
  }

  const wallet = unlockedWalletAtom.get()
  if (!wallet) {
    throw new Error('The local wallet is locked. Unlock it with its encryption password first.')
  }

  return wallet.connect(readProvider)
}
