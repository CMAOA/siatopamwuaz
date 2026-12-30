import { bsc } from 'wagmi/chains'

// Official BNB Chain endpoint. The old wagmi default (Ankr) needs an API key.
export const BSC_RPC_URL = 'https://bsc-dataseed.bnbchain.org'

export const bscChain = {
  ...bsc,
  rpcUrls: {
    default: { http: [BSC_RPC_URL] },
    public: { http: [BSC_RPC_URL] }
  }
}
