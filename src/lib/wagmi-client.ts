import { configureChains, createClient } from 'wagmi'
import { jsonRpcProvider } from 'wagmi/providers/jsonRpc'

import { BSC_RPC_URL, bscChain } from './chain'

const { provider } = configureChains(
  [bscChain],
  [jsonRpcProvider({ rpc: () => ({ http: BSC_RPC_URL }) })]
)

export const wagmiClient = createClient({
  provider
})
