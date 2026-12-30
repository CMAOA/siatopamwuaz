import { getQualifiedSignal } from './market-analysis'

export type TradingSignal = Awaited<ReturnType<typeof getQualifiedSignal>>

// The automated bot uses the same BNB/BTC multi-timeframe price analysis as
// the manual preview. Weak or conflicting setups are skipped, not forced.
export const calculateIsBullish = async (): Promise<TradingSignal> =>
  getQualifiedSignal()
