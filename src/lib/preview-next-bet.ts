import { getMarketAnalysis } from './market-analysis'

export const previewNextBet = async (): Promise<{
  direction: 'Bullish' | 'Bearish'
  dataSources: string[]
  dataWarnings: string[]
  oracleFresh: boolean
}> => {
  const analysis = await getMarketAnalysis()
  return {
    direction: analysis.direction,
    dataSources: analysis.dataSources,
    dataWarnings: analysis.dataWarnings,
    oracleFresh: analysis.oracleFresh
  }
}
