import { invoke } from '@tauri-apps/api'
import { Contract, utils } from 'ethers'

import { minScoreAtom } from './atoms'
import { createPancakePredictionContract, pancakePredictionContractConfig } from './pancake-prediction-contract-config'
import {
  MIN_TRAINING_SAMPLES,
  createLearner,
  learn,
  loadLearner,
  probabilityUp,
  saveLearner,
  toFeatures
} from './online-learner'
import { readProvider } from './signer'

export type Direction = 'Bullish' | 'Bearish'

type MarketSymbol = 'BNBUSDT' | 'BTCUSDT' | 'ETHUSDT'
type RawKline = [number, string, string, string, string, string, number]

export interface Candle {
  openTime: number
  open: number
  high: number
  low: number
  close: number
  volume: number
  closeTime: number
}

export interface TimeframeAnalysis {
  timeframe: string
  score: number
  rsi: number
  atrPercent: number
  volumeRatio: number
  close: number
  closeTime: number
}

export interface MarketAnalysis {
  direction: Direction
  score: number
  bnbPrice: number
  btcPrice: number
  ethPrice: number
  oraclePrice: number | null
  oracleUpdatedAt: number | null
  bnbTimeframes: TimeframeAnalysis[]
  btcTimeframes: TimeframeAnalysis[]
  ethTimeframes: TimeframeAnalysis[]
  timestamp: number
  dataSources: string[]
  dataWarnings: string[]
  oracleFresh: boolean
}

export interface QualifiedSignal extends MarketAnalysis {
  confluence: number
  averageScore: number
  timeframeScores: number[]
}

// Pancake Prediction rounds are five minutes long. The decision uses the
// live 1m signal and the current 5m context only.
const TIMEFRAMES = [
  { interval: '1m', weight: 0.72, milliseconds: 60_000 },
  { interval: '5m', weight: 0.28, milliseconds: 300_000 }
] as const

const KLINE_LIMIT = 180
const ANALYSIS_CACHE_MS = 3_000
let cachedMarketAnalysis: MarketAnalysis | null = null
let cachedMarketAnalysisAt = 0
let marketAnalysisRequest: Promise<MarketAnalysis> | null = null

const clamp = (value: number, min = -1, max = 1) =>
  Math.min(max, Math.max(min, value))

const isTauri = () =>
  typeof window !== 'undefined' && '__TAURI_IPC__' in window

type ServerMarketSnapshot = {
  generatedAt: number
  markets: Record<MarketSymbol, {
    candles: Record<'1m' | '5m', RawKline[]>
    selectedSource: string | null
    sourceStatus: Array<{ name: string; ok: boolean; error?: string; price?: number; updatedAt?: number }>
    quality: { ok: boolean; message: string }
  }>
  oracle: { price: number; updatedAt: number; fresh: boolean; signalFresh: boolean; address: string; roundId: string } | null
  oracleStatus: { name: string; ok: boolean; error?: string }
  coinGeckoStatus: { name: string; ok: boolean; error?: string }
  coinMarketCapStatus?: { name: string; ok: boolean; error?: string }
}

const parseKlines = (rows: RawKline[], symbol: MarketSymbol, interval: string) => {
  const now = Date.now()
  const candles = rows
    .filter((row) => Array.isArray(row) && row.length >= 7)
    .map((row): Candle => ({
      openTime: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      closeTime: Number(row[6])
    }))
    .filter((candle) =>
      candle.closeTime < now &&
      [candle.open, candle.high, candle.low, candle.close, candle.volume].every(Number.isFinite) &&
      candle.low > 0 && candle.close > 0 && candle.high >= candle.low
    )
    .sort((a, b) => a.openTime - b.openTime)

  const timeframe = TIMEFRAMES.find((item) => item.interval === interval)
  if (!timeframe || candles.length < 60) {
    throw new Error(`Not enough closed ${interval} candles for ${symbol}.`)
  }
  const latest = candles[candles.length - 1]
  if (now - latest.closeTime > timeframe.milliseconds * 3) {
    throw new Error(`Market data for ${symbol}/${interval} is stale.`)
  }
  return candles
}

const fetchServerMarketSnapshot = async (): Promise<ServerMarketSnapshot> => {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 15_000)
  try {
    const response = await fetch('/api/market-data', {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    })
    const text = await response.text()
    let payload: any
    try {
      payload = JSON.parse(text)
    } catch {
      throw new Error(
        `Vercel server API /api/market-data did not return JSON (HTTP ${response.status}). Confirm the api/market-data.ts function was deployed.`
      )
    }
    if (!response.ok) {
      throw new Error(payload?.error
        ? `${payload.error}${payload.details ? ` Details: ${payload.details}` : ''}`
        : `Server market-data API returned HTTP ${response.status}.`)
    }
    if (!payload?.markets?.BNBUSDT) {
      throw new Error('Server market-data API response is missing BNB/USD data.')
    }
    return payload as ServerMarketSnapshot
  } finally {
    clearTimeout(timeout)
  }
}

const fetchNativeKlines = async (symbol: MarketSymbol, interval: string) => {
  const raw = await invoke<string>('get_market_klines', {
    symbol,
    interval,
    limit: KLINE_LIMIT
  })
  const rows = JSON.parse(raw) as RawKline[]
  return parseKlines(rows, symbol, interval)
}

const emaSeries = (values: number[], period: number): Array<number | null> => {
  const result: Array<number | null> = Array(values.length).fill(null)
  if (values.length < period) return result

  const multiplier = 2 / (period + 1)
  let previous =
    values.slice(0, period).reduce((sum, value) => sum + value, 0) / period
  result[period - 1] = previous

  for (let index = period; index < values.length; index += 1) {
    previous = values[index] * multiplier + previous * (1 - multiplier)
    result[index] = previous
  }
  return result
}

const calculateRsi = (candles: Candle[], period = 14) => {
  if (candles.length <= period) return 50
  let gain = 0
  let loss = 0
  for (let index = 1; index <= period; index += 1) {
    const change = candles[index].close - candles[index - 1].close
    if (change > 0) gain += change
    else loss -= change
  }
  let averageGain = gain / period
  let averageLoss = loss / period

  for (let index = period + 1; index < candles.length; index += 1) {
    const change = candles[index].close - candles[index - 1].close
    averageGain = (averageGain * (period - 1) + Math.max(change, 0)) / period
    averageLoss =
      (averageLoss * (period - 1) + Math.max(-change, 0)) / period
  }

  if (averageLoss === 0) return 100
  if (averageGain === 0) return 0
  const relativeStrength = averageGain / averageLoss
  return 100 - 100 / (1 + relativeStrength)
}

const averageTrueRange = (candles: Candle[], period = 14) => {
  const ranges: number[] = []
  for (let index = 1; index < candles.length; index += 1) {
    const current = candles[index]
    const previousClose = candles[index - 1].close
    ranges.push(
      Math.max(
        current.high - current.low,
        Math.abs(current.high - previousClose),
        Math.abs(current.low - previousClose)
      )
    )
  }
  const recent = ranges.slice(-period)
  return recent.reduce((sum, value) => sum + value, 0) / recent.length
}

const analyzeTimeframe = (
  candles: Candle[],
  timeframe: (typeof TIMEFRAMES)[number]
): TimeframeAnalysis => {
  const closes = candles.map((candle) => candle.close)
  const ema9 = emaSeries(closes, 9)
  const ema21 = emaSeries(closes, 21)
  const ema50 = emaSeries(closes, 50)
  const macdFast = emaSeries(closes, 12)
  const macdSlow = emaSeries(closes, 26)
  const macdLine = closes.map((_, index) => {
    const fast = macdFast[index]
    const slow = macdSlow[index]
    return fast !== null && slow !== null ? fast - slow : 0
  })
  const macdSignal = emaSeries(macdLine.slice(25), 9)
  const index = candles.length - 1
  const latest = candles[index]
  const e9 = ema9[index] ?? latest.close
  const e21 = ema21[index] ?? latest.close
  const e50 = ema50[index] ?? latest.close
  const previousE21 = ema21[Math.max(20, index - 5)] ?? e21
  const atr = averageTrueRange(candles)
  const atrPercent = (atr / latest.close) * 100
  const safeAtr = Math.max(atr / latest.close, 0.00005)
  const rsi = calculateRsi(candles)

  const macdIndex = index - 25
  const macdHist =
    macdSignal[macdIndex] === null || macdSignal[macdIndex] === undefined
      ? 0
      : macdLine[index] - (macdSignal[macdIndex] ?? 0)

  const recent = candles.slice(-5)
  const priorVolume = candles.slice(-25, -5)
  const recentVolume =
    recent.reduce((sum, candle) => sum + candle.volume, 0) / recent.length
  const baselineVolume = priorVolume.length
    ? priorVolume.reduce((sum, candle) => sum + candle.volume, 0) /
      priorVolume.length
    : recentVolume
  const volumeRatio = baselineVolume > 0 ? recentVolume / baselineVolume : 1

  const vwapCandles = candles.slice(-20)
  const vwapVolume = vwapCandles.reduce((sum, candle) => sum + candle.volume, 0)
  const vwap =
    vwapVolume > 0
      ? vwapCandles.reduce(
          (sum, candle) =>
            sum + ((candle.high + candle.low + candle.close) / 3) * candle.volume,
          0
        ) / vwapVolume
      : latest.close

  const roc3 = latest.close / candles[index - 3].close - 1
  const closeLocation =
    latest.high > latest.low
      ? ((latest.close - latest.low) / (latest.high - latest.low)) * 2 - 1
      : 0

  // Each component is normalized by recent volatility before it is combined.
  const emaAlignment = clamp((e9 - e21) / latest.close / (safeAtr * 0.9))
  const priceTrend = clamp((latest.close - e21) / latest.close / (safeAtr * 1.5))
  const longTrend = clamp((latest.close - e50) / latest.close / (safeAtr * 2.2))
  const trendSlope = clamp((e21 - previousE21) / latest.close / (safeAtr * 2.5))
  const macdMomentum = clamp(macdHist / latest.close / (safeAtr * 0.35))
  const rsiMomentum = clamp((rsi - 50) / 22)
  const rateOfChange = clamp(roc3 / (safeAtr * 1.8))
  const vwapBias = clamp((latest.close - vwap) / latest.close / (safeAtr * 1.3))
  const volumeImpulse =
    clamp((volumeRatio - 0.8) / 1.2, 0, 1) * closeLocation

  const score = clamp(
    emaAlignment * 0.19 +
      priceTrend * 0.13 +
      longTrend * 0.09 +
      trendSlope * 0.13 +
      macdMomentum * 0.13 +
      rsiMomentum * 0.12 +
      rateOfChange * 0.09 +
      vwapBias * 0.07 +
      volumeImpulse * 0.05
  )

  // A highly abnormal volatility spike reduces the usefulness of the score.
  const atrHistory = candles.slice(-50).map((_, offset, array) => {
    const candleIndex = candles.length - array.length + offset
    const candle = candles[candleIndex]
    const previous = candles[candleIndex - 1]
    if (!previous) return 0
    return Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - previous.close),
      Math.abs(candle.low - previous.close)
    ) / candle.close
  })
  const meanAtr =
    atrHistory.reduce((sum, value) => sum + value, 0) /
    Math.max(atrHistory.length, 1)
  const currentAtr = atr / latest.close
  const volatilityRatio = meanAtr > 0 ? currentAtr / meanAtr : 1
  const volatilityAdjustedScore =
    volatilityRatio > 2.5 ? score * 0.7 : score

  return {
    timeframe: timeframe.interval,
    score: clamp(volatilityAdjustedScore),
    rsi,
    atrPercent,
    volumeRatio,
    close: latest.close,
    closeTime: latest.closeTime
  }
}

const weightedScore = (analyses: TimeframeAnalysis[]) => {
  const availableWeight = analyses.reduce((sum, item) => {
    const config = TIMEFRAMES.find((timeframe) => timeframe.interval === item.timeframe)
    return sum + (config?.weight ?? 0)
  }, 0)
  if (!availableWeight) return 0
  return analyses.reduce((total, analysis) => {
    const config = TIMEFRAMES.find((timeframe) => timeframe.interval === analysis.timeframe)
    return total + analysis.score * ((config?.weight ?? 0) / availableWeight)
  }, 0)
}

export const getMinimumSignalStrength = () => {
  const configured = Number(minScoreAtom.get())
  return Number.isFinite(configured) ? clamp(configured, 0.1, 0.7) : 0.25
}

const ORACLE_ABI = [
  'function decimals() view returns (uint8)',
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)'
]

const fetchNativeOracleReference = async (): Promise<{
  price: number
  updatedAt: number
} | null> => {
  try {
    const prediction = new Contract(
      pancakePredictionContractConfig.address,
      ['function oracle() view returns (address)'],
      readProvider
    )
    const oracleAddress = await prediction.oracle()
    const oracle = new Contract(oracleAddress, ORACLE_ABI, readProvider)
    const [decimals, round] = await Promise.all([
      oracle.decimals(),
      oracle.latestRoundData()
    ])
    const price = Number(utils.formatUnits(round.answer, decimals))
    const updatedAt = Number(round.updatedAt.toString()) * 1000
    if (
      !Number.isFinite(price) ||
      price <= 0 ||
      !Number.isFinite(updatedAt) ||
      Date.now() - updatedAt > 180_000
    ) return null
    return { price, updatedAt }
  } catch (error) {
    console.warn('Could not read the Pancake Chainlink oracle in Tauri.', error)
    return null
  }
}

const fetchNativeSymbolTimeframes = async (symbol: MarketSymbol) => {
  const results = await Promise.all(
    TIMEFRAMES.map(async (timeframe) => {
      try {
        const candles = await fetchNativeKlines(symbol, timeframe.interval)
        return analyzeTimeframe(candles, timeframe)
      } catch (error) {
        console.warn(`Native market data unavailable: ${symbol}/${timeframe.interval}`, error)
        if (symbol === 'BNBUSDT' && timeframe.interval === '1m') throw error
        return null
      }
    })
  )
  return results.filter((item): item is TimeframeAnalysis => item !== null)
}

const analyzeServerSymbol = (
  snapshot: ServerMarketSnapshot,
  symbol: MarketSymbol
): TimeframeAnalysis[] => {
  const market = snapshot.markets[symbol]
  if (!market) return []
  return TIMEFRAMES.flatMap((timeframe) => {
    try {
      const rows = market.candles?.[timeframe.interval]
      if (!Array.isArray(rows)) return []
      const candles = parseKlines(rows, symbol, timeframe.interval).slice(-KLINE_LIMIT)
      return [analyzeTimeframe(candles, timeframe)]
    } catch (error) {
      console.warn(`Server candle set unavailable: ${symbol}/${timeframe.interval}`, error)
      return []
    }
  })
}

const fetchMarketAnalysis = async (): Promise<MarketAnalysis> => {
  let bnbTimeframes: TimeframeAnalysis[]
  let btcTimeframes: TimeframeAnalysis[]
  let ethTimeframes: TimeframeAnalysis[]
  let oracleReference: { price: number; updatedAt: number } | null = null
  let dataSources: string[] = []
  let dataWarnings: string[] = []
  let oracleFresh = false

  if (isTauri()) {
    ;[bnbTimeframes, btcTimeframes, ethTimeframes, oracleReference] = await Promise.all([
      fetchNativeSymbolTimeframes('BNBUSDT'),
      fetchNativeSymbolTimeframes('BTCUSDT'),
      fetchNativeSymbolTimeframes('ETHUSDT'),
      fetchNativeOracleReference()
    ])
    dataSources = ['Tauri native market-data client']
    if (oracleReference) dataSources.push('Pancake settlement oracle')
  } else {
    const snapshot = await fetchServerMarketSnapshot()
    const bnbMarket = snapshot.markets.BNBUSDT
    const invalidMarkets = (['BNBUSDT', 'BTCUSDT', 'ETHUSDT'] as MarketSymbol[])
      .filter((symbol) => !snapshot.markets[symbol]?.quality?.ok)
    if (invalidMarkets.length) {
      const details = invalidMarkets.flatMap((symbol) => {
        const market = snapshot.markets[symbol]
        const message = market?.quality?.message || `${symbol} market-data validation failed.`
        const providerErrors = (market?.sourceStatus ?? [])
          .filter((source) => !source.ok && source.error)
          .map((source) => `${source.name}: ${source.error}`)
          .slice(0, 2)
        return [message, ...providerErrors]
      })
      throw new Error(details.join(' '))
    }

    bnbTimeframes = analyzeServerSymbol(snapshot, 'BNBUSDT')
    btcTimeframes = analyzeServerSymbol(snapshot, 'BTCUSDT')
    ethTimeframes = analyzeServerSymbol(snapshot, 'ETHUSDT')
    if (snapshot.oracle?.signalFresh) {
      oracleReference = {
        price: snapshot.oracle.price,
        updatedAt: snapshot.oracle.updatedAt
      }
      oracleFresh = true
    }
    dataSources = bnbMarket.sourceStatus
      .filter((source) => source.ok)
      .map((source) => source.name)
    if (snapshot.oracle?.fresh) {
      dataSources.push('Pancake Chainlink settlement oracle (reference only)')
    }
    if (!snapshot.oracle?.signalFresh) {
      dataWarnings.push(snapshot.oracleStatus?.error || 'Pancake Chainlink oracle has not updated in the last 60 seconds; excluded from minute-level scoring.')
    }
    if (!snapshot.coinGeckoStatus?.ok && snapshot.coinGeckoStatus?.error) {
      dataWarnings.push(`CoinGecko: ${snapshot.coinGeckoStatus.error}`)
    }
    if (snapshot.coinMarketCapStatus && !snapshot.coinMarketCapStatus.ok && snapshot.coinMarketCapStatus.error) {
      dataWarnings.push(`CoinMarketCap: ${snapshot.coinMarketCapStatus.error}`)
    }
    dataWarnings.push(...bnbMarket.sourceStatus
      .filter((source) => !source.ok && source.error && !(source.name.includes('CoinMarketCap OHLCV') && (source.error.includes('disabled') || source.error.includes('missing'))))
      .map((source) => `${source.name}: ${source.error}`)
      .slice(0, 4))
  }

  const bnbOneMinute = bnbTimeframes.find((item) => item.timeframe === '1m')
  if (!bnbOneMinute) {
    throw new Error('BNB/USDT 1m candles are unavailable or stale. The server did not provide a valid closed-candle set.')
  }

  const bnbScore = weightedScore(bnbTimeframes)
  const btcScore = weightedScore(btcTimeframes)
  const ethScore = weightedScore(ethTimeframes)
  const confirmation = [
    { score: btcScore, available: btcTimeframes.length > 0, weight: 0.10 },
    { score: ethScore, available: ethTimeframes.length > 0, weight: 0.05 }
  ]
  const availableConfirmationWeight = confirmation.reduce(
    (sum, item) => sum + (item.available ? item.weight : 0), 0
  )
  const confirmationScore = availableConfirmationWeight > 0
    ? confirmation.reduce(
        (sum, item) => sum + (item.available ? item.score * item.weight : 0), 0
      ) / availableConfirmationWeight
    : bnbScore

  // Keep live scoring identical to the historical replay. Historical
  // Chainlink observations are not available from the market-data API, so the
  // oracle is retained as a diagnostic/reference only and is not a directional
  // feature. This prevents the live model from using a signal the backtest
  // cannot reproduce.
  const baseScore = clamp(
    availableConfirmationWeight > 0
      ? (bnbScore * 0.82 + confirmationScore * 0.13) / 0.95
      : bnbScore
  )
  const learner = isTauri() ? null : loadLearner()
  const score = learner
    ? 2 * probabilityUp(learner, toFeatures(
        bnbOneMinute,
        bnbTimeframes.find((item) => item.timeframe === '5m'),
        btcScore,
        ethScore
      )) - 1
    : baseScore
  const direction: Direction = score >= 0 ? 'Bullish' : 'Bearish'

  return {
    direction,
    score,
    bnbPrice: bnbOneMinute.close,
    btcPrice: btcTimeframes.find((item) => item.timeframe === '1m')?.close ?? 0,
    ethPrice: ethTimeframes.find((item) => item.timeframe === '1m')?.close ?? 0,
    oraclePrice: oracleReference?.price ?? null,
    oracleUpdatedAt: oracleReference?.updatedAt ?? null,
    bnbTimeframes,
    btcTimeframes,
    ethTimeframes,
    timestamp: bnbOneMinute.closeTime,
    dataSources,
    dataWarnings,
    oracleFresh
  }
}

export const getMarketAnalysis = async (): Promise<MarketAnalysis> => {
  if (
    cachedMarketAnalysis &&
    Date.now() - cachedMarketAnalysisAt < ANALYSIS_CACHE_MS
  ) {
    return cachedMarketAnalysis
  }
  if (marketAnalysisRequest) return marketAnalysisRequest

  marketAnalysisRequest = fetchMarketAnalysis()
  try {
    const analysis = await marketAnalysisRequest
    cachedMarketAnalysis = analysis
    cachedMarketAnalysisAt = Date.now()
    return analysis
  } finally {
    marketAnalysisRequest = null
  }
}


let training: Promise<unknown> | null = null

// Relearn from the latest settled rounds in the background.
const refreshLearner = () => {
  const current = loadLearner()
  if (training || (current && Date.now() - current.trainedAt < 5 * 60_000)) return
  training = runHistoricalBacktest()
    .catch((error) => console.warn('Automatic learning failed.', error))
    .finally(() => { training = null })
}

export const getQualifiedSignal = async (): Promise<QualifiedSignal | null> => {
  if (!isTauri()) {
    refreshLearner()
    // No trained model means no bet.
    if (!loadLearner()) return null
  }
  const analysis = await getMarketAnalysis()
  const sign = Math.sign(analysis.score)
  if (sign === 0 || Math.abs(analysis.score) < getMinimumSignalStrength()) return null

  const bnbOneMinute = analysis.bnbTimeframes.find((item) => item.timeframe === '1m')
  const bnbFiveMinute = analysis.bnbTimeframes.find((item) => item.timeframe === '5m')
  const btcOneMinute = analysis.btcTimeframes.find((item) => item.timeframe === '1m')
  const ethOneMinute = analysis.ethTimeframes.find((item) => item.timeframe === '1m')

  // For real entries, require BNB's 1m and 5m trends plus BTC and ETH 1m
  // context to point in the same direction. Missing data means no bet, not
  // a forced guess or a fabricated fallback.
  const requiredConfirmations = [
    bnbOneMinute,
    bnbFiveMinute,
    btcOneMinute,
    ethOneMinute
  ]
  // The web build lets the learned model decide; the desktop build keeps the fixed rules.
  if (
    requiredConfirmations.some((item) => !item) ||
    isTauri() && requiredConfirmations.some(
      (item) => !item || Math.sign(item.score) !== sign
    )
  ) {
    return null
  }

  const aligned = requiredConfirmations.length
  return {
    ...analysis,
    confluence: aligned / 4,
    averageScore: analysis.score,
    timeframeScores: analysis.bnbTimeframes.map((timeframe) => timeframe.score)
  }
}

// Historical tests use the official Pancake Prediction round prices as labels.
// Only exchange candles that had closed by 20 seconds before each lock are used
// as model inputs, matching the local private-key entry window without using
// candles or price data from after the simulated decision time.
export interface HistoricalBacktestRecord {
  epoch: number
  lockTimestamp: number
  direction: Direction
  outcome: Direction | 'Tie'
  score: number
  qualified: boolean
  correct: boolean
}

export interface BacktestMetrics {
  samples: number
  wins: number
  losses: number
  ties: number
  winRate: number | null
  directionalAccuracy: number | null
  wilsonLower95: number | null
}

export interface HistoricalBacktestResult {
  generatedAt: number
  availableSettledRounds: number
  evaluatedRounds: number
  skippedForData: number
  roundLookupFailures: number
  missingOrUnsettledRounds: number
  all: BacktestMetrics
  qualified: BacktestMetrics
  holdoutAll: BacktestMetrics
  holdoutQualified: BacktestMetrics
  holdoutStartTimestamp: number | null
  records: HistoricalBacktestRecord[]
  notes: string[]
}

const BACKTEST_ROUNDS = 180

const historicalCandlesAt = (
  rows: RawKline[],
  cutoffMs: number,
  interval: '1m' | '5m'
): Candle[] => {
  const timeframe = TIMEFRAMES.find((item) => item.interval === interval)
  if (!timeframe) return []

  const candles = rows
    .filter((row) => Array.isArray(row) && row.length >= 7)
    .map((row): Candle => ({
      openTime: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      closeTime: Number(row[6])
    }))
    .filter((candle) =>
      candle.closeTime <= cutoffMs &&
      [candle.openTime, candle.open, candle.high, candle.low, candle.close, candle.volume, candle.closeTime].every(Number.isFinite) &&
      candle.low > 0 &&
      candle.close > 0 &&
      candle.high >= candle.low &&
      candle.low <= Math.min(candle.open, candle.close) &&
      candle.high >= Math.max(candle.open, candle.close)
    )
    .sort((a, b) => a.openTime - b.openTime)

  const latest = candles[candles.length - 1]
  if (
    candles.length < 60 ||
    !latest ||
    cutoffMs - latest.closeTime > timeframe.milliseconds * 3
  ) {
    return []
  }

  return candles.slice(-KLINE_LIMIT)
}

const historicalSymbolAnalysis = (
  snapshot: ServerMarketSnapshot,
  symbol: MarketSymbol,
  cutoffMs: number
) => {
  const market = snapshot.markets?.[symbol]
  if (!market?.candles) return null

  const oneMinute = historicalCandlesAt(
    market.candles['1m'] ?? [],
    cutoffMs,
    '1m'
  )
  const fiveMinute = historicalCandlesAt(
    market.candles['5m'] ?? [],
    cutoffMs,
    '5m'
  )

  if (oneMinute.length < 60) return null
  const analyses: TimeframeAnalysis[] = [
    analyzeTimeframe(oneMinute, TIMEFRAMES[0])
  ]
  if (fiveMinute.length >= 60) {
    analyses.push(analyzeTimeframe(fiveMinute, TIMEFRAMES[1]))
  }

  return {
    analyses,
    score: weightedScore(analyses),
    oneMinute: analyses.find((item) => item.timeframe === '1m') ?? null,
    fiveMinute: analyses.find((item) => item.timeframe === '5m') ?? null
  }
}

const backtestMetrics = (records: HistoricalBacktestRecord[]): BacktestMetrics => {
  const samples = records.length
  const wins = records.filter(
    (record) => record.outcome !== 'Tie' && record.direction === record.outcome
  ).length
  const ties = records.filter((record) => record.outcome === 'Tie').length
  const losses = samples - wins
  const decisive = samples - ties
  const winRate = samples ? wins / samples : null
  const directionalAccuracy = decisive ? wins / decisive : null

  if (!samples || winRate === null) {
    return {
      samples,
      wins,
      losses,
      ties,
      winRate: null,
      directionalAccuracy: null,
      wilsonLower95: null
    }
  }

  // Wilson score lower bound for the actual win rate. Ties count as non-wins
  // because they do not produce a winning Pancake Prediction bet.
  const z = 1.96
  const p = winRate
  const denominator = 1 + (z * z) / samples
  const center = p + (z * z) / (2 * samples)
  const margin =
    z *
    Math.sqrt(
      (p * (1 - p)) / samples +
      (z * z) / (4 * samples * samples)
    )
  const wilsonLower95 = Math.max(0, (center - margin) / denominator)

  return {
    samples,
    wins,
    losses,
    ties,
    winRate,
    directionalAccuracy,
    wilsonLower95
  }
}

export const runHistoricalBacktest = async (minimumScore = getMinimumSignalStrength()): Promise<HistoricalBacktestResult> => {
  if (isTauri()) {
    throw new Error('Historical on-chain backtest is currently available in the web build only.')
  }

  const snapshot = await fetchServerMarketSnapshot()
  if (!snapshot.markets?.BNBUSDT?.candles?.['1m']?.length) {
    throw new Error('The market-data API did not return historical BNB 1m candles.')
  }
  const invalidMarkets = (['BNBUSDT', 'BTCUSDT', 'ETHUSDT'] as MarketSymbol[])
    .filter((symbol) => !snapshot.markets[symbol]?.quality?.ok)
  if (invalidMarkets.length) {
    throw new Error(`Historical test stopped because current source validation failed for: ${invalidMarkets.join(', ')}.`)
  }

  const contract = createPancakePredictionContract(readProvider)
  const currentEpoch = (await contract.currentEpoch()).toNumber()
  const epochs = Array.from(
    { length: BACKTEST_ROUNDS },
    (_, index) => currentEpoch - index - 1
  ).filter((epoch) => epoch > 0)

  const fetchedRounds: Array<{
    epoch: number
    round: any
  }> = []
  let cursor = 0
  let roundLookupFailures = 0
  let missingOrUnsettledRounds = 0

  // Keep RPC concurrency bounded to reduce rate-limit and timeout failures.
  const workers = Array.from({ length: 8 }, async () => {
    while (cursor < epochs.length) {
      const epoch = epochs[cursor]
      cursor += 1
      try {
        const round = await contract.rounds(epoch)
        if (
          round.oracleCalled &&
          round.lockTimestamp.toNumber() > 0 &&
          round.closeTimestamp.toNumber() < Math.floor(Date.now() / 1000) &&
          round.lockPrice.gt(0) &&
          round.closePrice.gt(0)
        ) {
          fetchedRounds.push({ epoch, round })
        } else {
          missingOrUnsettledRounds += 1
        }
      } catch (error) {
        roundLookupFailures += 1
        console.warn(`Backtest could not load Pancake round ${epoch}`, error)
      }
    }
  })
  await Promise.all(workers)

  fetchedRounds.sort(
    (a, b) =>
      a.round.lockTimestamp.toNumber() - b.round.lockTimestamp.toNumber()
  )

  const records: HistoricalBacktestRecord[] = []
  let skippedForData = 0

  let learner = createLearner()
  // Rounds are learned only once they had closed before the decision time.
  const pending: Array<{ closeTimestamp: number; x: number[]; outcome: Direction | 'Tie' }> = []
  const learnUntil = (seconds: number) => {
    while (pending.length && pending[0].closeTimestamp < seconds) {
      const item = pending.shift()!
      if (item.outcome !== 'Tie') learner = learn(learner, item.x, item.outcome === 'Bullish')
    }
  }

  for (const { epoch, round } of fetchedRounds) {
    const lockTimestamp = round.lockTimestamp.toNumber()
    const cutoffMs = lockTimestamp * 1000 - 20_000

    const bnb = historicalSymbolAnalysis(snapshot, 'BNBUSDT', cutoffMs)
    const btc = historicalSymbolAnalysis(snapshot, 'BTCUSDT', cutoffMs)
    const eth = historicalSymbolAnalysis(snapshot, 'ETHUSDT', cutoffMs)

    if (!bnb?.oneMinute || !btc?.oneMinute || !eth?.oneMinute) {
      skippedForData += 1
      continue
    }

    const confirmationScore = (btc.score * 0.10 + eth.score * 0.05) / 0.15
    // Historical Chainlink observations are not included in the market-data
    // endpoint. Renormalize the BNB/BTC/ETH weights to avoid treating the
    // unavailable historical oracle component as a bearish or bullish signal.
    const baseScore = clamp((bnb.score * 0.82 + confirmationScore * 0.13) / 0.95)
    learnUntil(cutoffMs / 1000)
    const x = toFeatures(bnb.oneMinute, bnb.fiveMinute, btc.score, eth.score)
    const trained = learner.samples >= MIN_TRAINING_SAMPLES
    const score = trained ? 2 * probabilityUp(learner, x) - 1 : baseScore
    const sign = Math.sign(score)
    if (sign === 0) {
      skippedForData += 1
      continue
    }

    const direction: Direction = sign > 0 ? 'Bullish' : 'Bearish'
    const outcome: Direction | 'Tie' = round.closePrice.gt(round.lockPrice)
      ? 'Bullish'
      : round.closePrice.lt(round.lockPrice)
      ? 'Bearish'
      : 'Tie'

    pending.push({ closeTimestamp: round.closeTimestamp.toNumber(), x, outcome })

    const qualified =
      trained && Math.abs(score) >= minimumScore && Boolean(bnb.fiveMinute)

    records.push({
      epoch,
      lockTimestamp,
      direction,
      outcome,
      score,
      qualified,
      correct: outcome !== 'Tie' && outcome === direction
    })
  }

  if (!records.length) {
    throw new Error('No historical rounds had enough closed market data for a valid no-lookahead backtest.')
  }

  learnUntil(Math.floor(Date.now() / 1000))
  saveLearner(learner)

  const holdoutIndex = Math.max(1, Math.floor(records.length * 0.7))
  const holdout = records.slice(holdoutIndex)
  const holdoutStartTimestamp = holdout[0]?.lockTimestamp ?? null

  return {
    generatedAt: Date.now(),
    availableSettledRounds: fetchedRounds.length,
    evaluatedRounds: records.length,
    skippedForData,
    roundLookupFailures,
    missingOrUnsettledRounds,
    all: backtestMetrics(records),
    qualified: backtestMetrics(records.filter((record) => record.qualified)),
    holdoutAll: backtestMetrics(holdout),
    holdoutQualified: backtestMetrics(holdout.filter((record) => record.qualified)),
    holdoutStartTimestamp,
    records: records.slice(-30).reverse(),
    notes: [
      'Prediction time is simulated at 20 seconds before each official Pancake lock, inside the local private-key entry window (8–30 seconds).',
      'Only exchange candles closed by that cutoff are used; no future candle is included.',
      'The official Pancake round lockPrice and closePrice define the result. Ties count as non-wins.',
      'Historical Chainlink observations are not included in the market snapshot; only the settlement labels are official on-chain values.',
      'The last 30% of evaluated rounds is a chronological holdout. The score threshold is not optimized on that holdout.',
      `On-chain round lookup failures: ${roundLookupFailures}; missing or unsettled rounds: ${missingOrUnsettledRounds}. Any non-zero count blocks live betting.`,
      'This result is a historical test, not a prediction or guarantee for the next round.'
    ]
  }
}
