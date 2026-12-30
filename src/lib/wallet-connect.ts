import { Web3Provider } from '@ethersproject/providers'
import { EthereumProvider } from '@walletconnect/ethereum-provider'
import { utils } from 'ethers'
import { BSC_RPC_URL, bscChain as bsc } from './chain'

import {
  walletConnectAddressAtom,
  walletConnectProjectIdAtom,
  walletTypeAtom,
  unlockedWalletAtom
} from './atoms'

type Provider = Awaited<ReturnType<typeof EthereumProvider.init>>

let providerPromise: Promise<Provider> | null = null
let providerProjectId = ''
let pendingConnection: Promise<void> | null = null
let pairingUri = ''
const uriListeners = new Set<(uri: string) => void>()

const setAccount = (accounts: string[]) =>
  walletConnectAddressAtom.set(
    accounts[0] ? utils.getAddress(accounts[0]) : ''
  )

const getProvider = () => {
  const projectId = walletConnectProjectIdAtom.get().trim()
  if (!projectId) throw new Error('WalletConnect Project ID is missing.')

  if (!providerPromise || providerProjectId !== projectId) {
    providerProjectId = projectId
    providerPromise = EthereumProvider.init({
      projectId,
      chains: [bsc.id],
      showQrModal: false,
      rpcMap: { [bsc.id]: BSC_RPC_URL },
      metadata: {
        name: 'Pancake Wizard',
        description: 'Pancake Prediction assistant',
        url: 'https://github.com/modagavr/pancake-wizard',
        icons: []
      }
    }).then((provider) => {
      provider.on('display_uri', (uri: string) => {
        pairingUri = uri
        uriListeners.forEach((listener) => listener(uri))
      })
      provider.on('accountsChanged', setAccount)
      provider.on('disconnect', () => walletConnectAddressAtom.set(''))
      return provider
    })
    providerPromise.catch(() => (providerPromise = null))
  }

  return providerPromise
}

export const onPairingUri = (listener: (uri: string) => void) => {
  uriListeners.add(listener)
  if (pairingUri) listener(pairingUri)
  return () => {
    uriListeners.delete(listener)
  }
}

export const connectWallet = () => {
  if (!pendingConnection) {
    pendingConnection = (async () => {
      const provider = await getProvider()
      if (!provider.session) await provider.connect()
      setAccount(provider.accounts)
      // Do not keep a decrypted local private-key wallet in memory when the
      // user switches to WalletConnect.
      unlockedWalletAtom.set(null)
      walletTypeAtom.set('walletconnect')
    })().finally(() => {
      pendingConnection = null
      pairingUri = ''
    })
  }

  return pendingConnection
}

// Reuses a session approved earlier, so no new QR scan after a restart.
export const restoreWallet = async () => {
  if (walletTypeAtom.get() !== 'walletconnect') return
  const provider = await getProvider()
  if (provider.session) setAccount(provider.accounts)
}

export const disconnectWallet = async () => {
  try {
    const provider = await getProvider()
    if (provider.session) await provider.disconnect()
  } finally {
    walletConnectAddressAtom.set('')
    walletTypeAtom.set('privatekey')
  }
}

export const getWalletConnectSigner = async () => {
  const provider = await getProvider()
  if (!provider.session) throw new Error('Wallet is not connected.')

  const web3Provider = new Web3Provider(provider, 'any')
  const { chainId } = await web3Provider.getNetwork()
  if (chainId !== bsc.id) {
    throw new Error('Switch your wallet to BNB Smart Chain.')
  }

  return web3Provider.getSigner(walletConnectAddressAtom.get())
}
