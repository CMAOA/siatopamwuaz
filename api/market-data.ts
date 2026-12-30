import { utils } from 'ethers'

type MarketSymbol = 'BNBUSDT' | 'BTCUSDT' | 'ETHUSDT'
type Candle = {
  openTime: number
  open: number
  high: number
  low: number
  close: number
  volume: number
  closeTime: number
}
type RawKline = [number, string, string, string, string, string, number]
type ProviderStatus = {
  name: string
  ok: boolean
  price?: number
  updatedAt?: number
  latencyMs: number
  error?: string
}
type ProviderCandles = ProviderStatus & { candles?: Candle[] }
type OracleStatus = {
  price: number
  updatedAt: number
  fresh: boolean
  signalFresh: boolean
  address: string
  roundId: string
} | null
type SpotQuote = { price: number; updatedAt: number } | null

const SYMBOLS: MarketSymbol[] = ['BNBUSDT', 'BTCUSDT', 'ETHUSDT']
const CMC_IDS: Record<MarketSymbol, string> = {
  BNBUSDT: '1839',
  BTCUSDT: '1',
  ETHUSDT: '1027'
}
const COINGECKO_IDS: Record<MarketSymbol, string> = {
  BNBUSDT: 'binancecoin',
  BTCUSDT: 'bitcoin',
  ETHUSDT: 'ethereum'
}
const PANCAKE_PREDICTION_ADDRESS = '0x18B2A687610328590Bc8F2e5fEdDe3b582A49cdA'
const MINUTE_MS = 60_000
const FIVE_MINUTES_MS = 300_000
const CANDLE_COUNT = 1000
const RETURN_CANDLE_COUNT = 1000
const REQUEST_TIMEOUT_MS = 4_500
const MAX_CANDLE_AGE_MS = 180_000
const MAX_QUOTE_AGE_MS = 180_000
// Pancake documents its Chainlink settlement oracle as updating at intervals
// of up to about 20 seconds. Allow 60s for RPC/network jitter; older values are
// reference-only up to 5m and must not influence a minute-level signal.
const MAX_ORACLE_REFERENCE_AGE_MS = 5 * 60_000
const MAX_ORACLE_SIGNAL_AGE_MS = 60_000
const MAX_PRICE_DEVIATION_PCT = 1.25
const CACHE_MS = 7_000

const predictionInterface = new utils.Interface([
  'function oracle() view returns (address)'
])
const oracleInterface = new utils.Interface([
  'function decimals() view returns (uint8)',
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)'
])

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=0, s-maxage=5, stale-while-revalidate=2',
      'X-Content-Type-Options': 'nosniff'
    }
  })

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

const fetchJson = async (url: string, init: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS) => {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        ...(init.headers ?? {})
      }
    })
    const text = await response.text()
    let payload: any
    try {
      payload = JSON.parse(text)
    } catch {
      throw new Error(`Upstream returned invalid JSON (HTTP ${response.status}).`)
    }
    if (!response.ok) {
      const upstreamMessage =
        payload?.status?.error_message ??
        payload?.retMsg ??
        payload?.msg ??
        payload?.message ??
        `HTTP ${response.status}`
      throw new Error(String(upstreamMessage).slice(0, 180))
    }
    return payload
  } finally {
    clearTimeout(timeout)
  }
}

const normalizeCandle = (
  openTime: number,
  open: unknown,
  high: unknown,
  low: unknown,
  close: unknown,
  volume: unknown,
  closeTime: number
): Candle | null => {
  const candle = {
    openTime,
    open: Number(open),
    high: Number(high),
    low: Number(low),
    close: Number(close),
    volume: Number(volume),
    closeTime
  }
  if (
    !Number.isFinite(candle.openTime) ||
    !Number.isFinite(candle.closeTime) ||
    ![candle.open, candle.high, candle.low, candle.close, candle.volume].every(Number.isFinite) ||
    candle.open <= 0 || candle.high <= 0 || candle.low <= 0 || candle.close <= 0 ||
    candle.high < Math.max(candle.open, candle.close, candle.low) ||
    candle.low > Math.min(candle.open, candle.close) ||
    candle.volume < 0
  ) return null
  return candle
}

const sortAndClean = (candles: Array<Candle | null>) => {
  const unique = new Map<number, Candle>()
  for (const candle of candles) {
    if (candle && candle.closeTime < Date.now()) unique.set(candle.openTime, candle)
  }
  return [...unique.values()].sort((a, b) => a.openTime - b.openTime)
}

const fetchBybitCandles = async (symbol: MarketSymbol): Promise<Candle[]> => {
  const url = new URL('https://api.bybit.com/v5/market/kline')
  url.searchParams.set('category', 'spot')
  url.searchParams.set('symbol', symbol)
  url.searchParams.set('interval', '1')
  url.searchParams.set('limit', String(CANDLE_COUNT))
  const payload = await fetchJson(url.toString())
  if (payload?.retCode !== 0 || !Array.isArray(payload?.result?.list)) {
    throw new Error(payload?.retMsg || 'Bybit did not return spot candles.')
  }
  const candles = payload.result.list.map((row: unknown[]) => {
    if (!Array.isArray(row) || row.length < 6) return null
    const openTime = Number(row[0])
    return normalizeCandle(openTime, row[1], row[2], row[3], row[4], row[5], openTime + MINUTE_MS - 1)
  })
  return sortAndClean(candles)
}

const fetchOkxCandles = async (symbol: MarketSymbol): Promise<Candle[]> => {
  const instrument = symbol.replace('USDT', '-USDT')
  const allRows: unknown[][] = []
  let after: string | undefined
  let previousOldest = Number.POSITIVE_INFINITY

  // OKX returns at most 300 rows per request. Page backwards to cover enough
  // closed 1m candles for indicators and aligned 5m aggregation.
  for (let page = 0; page < 4 && allRows.length < CANDLE_COUNT; page += 1) {
    const url = new URL('https://www.okx.com/api/v5/market/candles')
    url.searchParams.set('instId', instrument)
    url.searchParams.set('bar', '1m')
    url.searchParams.set('limit', '300')
    if (after) url.searchParams.set('after', after)

    const payload = await fetchJson(url.toString(), {}, 1_800)
    if (payload?.code !== '0' || !Array.isArray(payload?.data)) {
      throw new Error(payload?.msg || 'OKX returned no spot candles.')
    }
    const rows = payload.data as unknown[][]
    if (!rows.length) break
    allRows.push(...rows)

    const timestamps = rows
      .map((row) => Array.isArray(row) ? Number(row[0]) : NaN)
      .filter(Number.isFinite)
    if (!timestamps.length) break
    const oldest = Math.min(...timestamps)
    if (oldest >= previousOldest || rows.length < 300) break
    previousOldest = oldest
    after = String(oldest)
  }

  return sortAndClean(allRows.map((row) => {
    if (!Array.isArray(row) || row.length < 9 || String(row[8]) !== '1') return null
    const openTime = Number(row[0])
    // OKX fields: ts, open, high, low, close, base vol, quote vol, quote vol USD, confirm.
    return normalizeCandle(openTime, row[1], row[2], row[3], row[4], row[5], openTime + MINUTE_MS - 1)
  }))
}

const fetchGateCandles = async (symbol: MarketSymbol): Promise<Candle[]> => {
  const url = new URL('https://api.gateio.ws/api/v4/spot/candlesticks')
  url.searchParams.set('currency_pair', symbol.replace('USDT', '_USDT'))
  url.searchParams.set('interval', '1m')
  url.searchParams.set('limit', String(CANDLE_COUNT))
  const payload = await fetchJson(url.toString())
  if (!Array.isArray(payload)) throw new Error('Gate.io returned an invalid candle array.')
  return sortAndClean(payload.map((row: unknown[]) => {
    if (!Array.isArray(row) || row.length < 6) return null
    const openTime = Number(row[0]) * 1000
    // Gate.io's current REST schema has an optional close flag at index 7;
    // compatible responses may omit it or expose it at index 6. Time-based
    // filtering in sortAndClean still excludes an unfinished current candle.
    const closeFlag = row.length > 7 ? row[7] : (typeof row[6] === 'boolean' ? row[6] : undefined)
    if (closeFlag === false || closeFlag === 'false') return null
    const baseVolume = row.length > 7
      ? row[6]
      : (row[6] === 'true' || row[6] === 'false' ? 0 : (row[6] ?? 0))
    // Gate.io fields: time, quote volume, close, high, low, open, base volume, closed.
    return normalizeCandle(openTime, row[5], row[3], row[4], row[2], baseVolume, openTime + MINUTE_MS - 1)
  }))
}

const fetchKuCoinCandles = async (symbol: MarketSymbol): Promise<Candle[]> => {
  const url = new URL('https://api.kucoin.com/api/v1/market/candles')
  url.searchParams.set('symbol', symbol.replace('USDT', '-USDT'))
  url.searchParams.set('type', '1min')
  const payload = await fetchJson(url.toString())
  if (payload?.code !== '200000' || !Array.isArray(payload?.data)) {
    throw new Error(payload?.msg || 'KuCoin returned no candle data.')
  }
  return sortAndClean(payload.data.map((row: unknown[]) => {
    if (!Array.isArray(row) || row.length < 6) return null
    const openTime = Number(row[0]) * 1000
    // KuCoin fields: time, open, close, high, low, base volume, quote turnover.
    return normalizeCandle(openTime, row[1], row[3], row[4], row[2], row[5], openTime + MINUTE_MS - 1)
  }))
}

const fetchCoinMarketCapCandles = async (symbol: MarketSymbol): Promise<Candle[]> => {
  const apiKey = process.env.COINMARKETCAP_API_KEY
  if (process.env.ENABLE_CMC_OHLCV !== 'true') {
    throw new Error('Optional CMC 1m OHLCV is disabled by default. Enable it only with an Enterprise plan.')
  }
  if (!apiKey) {
    throw new Error('COINMARKETCAP_API_KEY is missing; CMC 1m OHLCV requires an Enterprise key.')
  }
  const url = new URL('https://pro-api.coinmarketcap.com/v5/cryptocurrency/ohlcv/historical')
  url.searchParams.set('id', CMC_IDS[symbol])
  url.searchParams.set('interval', '1m')
  url.searchParams.set('count', String(CANDLE_COUNT))
  const payload = await fetchJson(url.toString(), {
    headers: { 'X-CMC_PRO_API_KEY': apiKey }
  })
  if (!Array.isArray(payload?.data)) {
    throw new Error(payload?.status?.error_message || 'CoinMarketCap returned no OHLCV candles.')
  }
  return sortAndClean(payload.data.map((row: unknown[]) => {
    if (!Array.isArray(row) || row.length < 10) return null
    const openTime = Date.parse(String(row[6]))
    const closeTime = Date.parse(String(row[9]))
    // CMC documents 1m volume as rolling 24h volume, not per-minute volume.
    // Zero keeps it out of per-candle volume/VWAP calculations.
    return normalizeCandle(openTime, row[0], row[1], row[2], row[3], 0, closeTime)
  }))
}

const captureCandles = async (
  name: string,
  loader: () => Promise<Candle[]>
): Promise<ProviderCandles> => {
  const started = Date.now()
  try {
    const candles = await loader()
    const latest = candles[candles.length - 1]
    if (!latest) throw new Error('No closed candles returned.')
    if (Date.now() - latest.closeTime > MAX_CANDLE_AGE_MS) {
      throw new Error('Latest closed candle is stale.')
    }
    if (candles.length < 320) {
      throw new Error(`Only ${candles.length} closed candles returned; at least 320 are required.`)
    }
    return {
      name,
      ok: true,
      candles,
      price: latest.close,
      updatedAt: latest.closeTime,
      latencyMs: Date.now() - started
    }
  } catch (error) {
    return {
      name,
      ok: false,
      latencyMs: Date.now() - started,
      error: errorMessage(error).slice(0, 220)
    }
  }
}

const fetchCoinMarketCapQuotes = async () => {
  const started = Date.now()
  const apiKey = process.env.COINMARKETCAP_API_KEY
  try {
    // CoinMarketCap exposes a keyless public endpoint for latest quotes. When a
    // Pro key is configured, use the authenticated production endpoint instead.
    const base = apiKey
      ? 'https://pro-api.coinmarketcap.com/v3/cryptocurrency/quotes/latest'
      : 'https://pro-api.coinmarketcap.com/public-api/v3/cryptocurrency/quotes/latest'
    const url = new URL(base)
    url.searchParams.set('id', CMC_IDS.BNBUSDT + ',' + CMC_IDS.BTCUSDT + ',' + CMC_IDS.ETHUSDT)
    url.searchParams.set('convert', 'USD')
    const headers: Record<string, string> = {}
    if (apiKey) headers['X-CMC_PRO_API_KEY'] = apiKey
    const payload = await fetchJson(url.toString(), { headers })
    const values = Array.isArray(payload?.data)
      ? payload.data
      : Object.values(payload?.data ?? {})
    const quotes: Record<MarketSymbol, SpotQuote> = {
      BNBUSDT: null,
      BTCUSDT: null,
      ETHUSDT: null
    }
    const symbolById: Record<string, MarketSymbol> = {
      '1839': 'BNBUSDT',
      '1': 'BTCUSDT',
      '1027': 'ETHUSDT'
    }
    for (const item of values as any[]) {
      const symbol = symbolById[String(item?.id)]
      if (!symbol) continue
      const quote = Array.isArray(item?.quote)
        ? item.quote.find((entry: any) => entry?.symbol === 'USD') ?? item.quote[0]
        : (item?.quote?.USD ?? item?.quote)
      const price = Number(quote?.price)
      const updatedAt = Date.parse(String(quote?.last_updated ?? item?.last_updated ?? ''))
      if (Number.isFinite(price) && price > 0 && Number.isFinite(updatedAt)) {
        quotes[symbol] = { price, updatedAt }
      }
    }
    const ok = Object.values(quotes).some(Boolean)
    return {
      name: 'CoinMarketCap spot quotes',
      ok,
      latencyMs: Date.now() - started,
      quotes,
      error: ok ? undefined : 'CoinMarketCap returned no usable USD quotes.'
    }
  } catch (error) {
    return {
      name: 'CoinMarketCap spot quotes',
      ok: false,
      latencyMs: Date.now() - started,
      quotes: { BNBUSDT: null, BTCUSDT: null, ETHUSDT: null },
      error: errorMessage(error).slice(0, 180)
    }
  }
}

const fetchCoinGeckoQuotes = async () => {
  const started = Date.now()
  try {
    const url = new URL('https://api.coingecko.com/api/v3/simple/price')
    url.searchParams.set('ids', 'binancecoin,bitcoin,ethereum')
    url.searchParams.set('vs_currencies', 'usd')
    url.searchParams.set('include_last_updated_at', 'true')
    const headers: Record<string, string> = {}
    if (process.env.COINGECKO_DEMO_API_KEY) {
      headers['x-cg-demo-api-key'] = process.env.COINGECKO_DEMO_API_KEY
    }
    const payload = await fetchJson(url.toString(), { headers })
    const result: Record<MarketSymbol, { price: number; updatedAt: number } | null> = {
      BNBUSDT: null,
      BTCUSDT: null,
      ETHUSDT: null
    }
    for (const symbol of SYMBOLS) {
      const quote = payload?.[COINGECKO_IDS[symbol]]
      const price = Number(quote?.usd)
      const updatedAt = Number(quote?.last_updated_at) * 1000
      if (Number.isFinite(price) && price > 0 && Number.isFinite(updatedAt)) {
        result[symbol] = { price, updatedAt }
      }
    }
    return {
      name: 'CoinGecko spot quotes',
      ok: Object.values(result).some(Boolean),
      latencyMs: Date.now() - started,
      quotes: result,
      error: Object.values(result).some(Boolean) ? undefined : 'No usable CoinGecko quotes returned.'
    }
  } catch (error) {
    return {
      name: 'CoinGecko spot quotes',
      ok: false,
      latencyMs: Date.now() - started,
      quotes: { BNBUSDT: null, BTCUSDT: null, ETHUSDT: null },
      error: errorMessage(error).slice(0, 180)
    }
  }
}

const rpcCall = async (rpcUrl: string, to: string, data: string) => {
  const payload = await fetchJson(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to, data }, 'latest']
    })
  }, 2_200)
  if (payload?.error) throw new Error(payload.error.message || 'BSC RPC eth_call failed.')
  if (typeof payload?.result !== 'string' || payload.result === '0x') {
    throw new Error('BSC RPC returned an empty eth_call result.')
  }
  return payload.result as string
}

const readOracleFromRpc = async (rpcUrl: string): Promise<{
  price: number
  updatedAt: number
  fresh: boolean
  signalFresh: boolean
  address: string
  roundId: string
}> => {
  const encodedOracle = await rpcCall(
    rpcUrl,
    PANCAKE_PREDICTION_ADDRESS,
    predictionInterface.encodeFunctionData('oracle')
  )
  const [oracleAddress] = predictionInterface.decodeFunctionResult('oracle', encodedOracle)
  const address = String(oracleAddress)
  const [encodedDecimals, encodedRound] = await Promise.all([
    rpcCall(rpcUrl, address, oracleInterface.encodeFunctionData('decimals')),
    rpcCall(rpcUrl, address, oracleInterface.encodeFunctionData('latestRoundData'))
  ])
  const [decimalsValue] = oracleInterface.decodeFunctionResult('decimals', encodedDecimals)
  const round = oracleInterface.decodeFunctionResult('latestRoundData', encodedRound)
  const roundId = round[0].toString()
  const answer = round[1]
  const updatedAt = Number(round[3].toString()) * 1000
  const price = Number(utils.formatUnits(answer, Number(decimalsValue.toString())))
  const age = Date.now() - updatedAt
  const fresh = Number.isFinite(updatedAt) && age >= 0 && age <= MAX_ORACLE_REFERENCE_AGE_MS
  const signalFresh = fresh && age <= MAX_ORACLE_SIGNAL_AGE_MS
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(updatedAt) || updatedAt <= 0) {
    throw new Error('Pancake oracle returned an invalid price or timestamp.')
  }
  return { price, updatedAt, fresh, signalFresh, address, roundId }
}

const fetchPancakeOracle = async (): Promise<{ status: ProviderStatus; oracle: OracleStatus }> => {
  const started = Date.now()
  const rpcUrls = [
    process.env.BSC_RPC_URL,
    'https://bsc-dataseed.bnbchain.org',
    'https://bsc-rpc.publicnode.com'
  ].filter((value, index, all): value is string => Boolean(value) && all.indexOf(value) === index)

  try {
    const oracle = await Promise.any(rpcUrls.map((rpcUrl) => readOracleFromRpc(rpcUrl)))
    return {
      status: {
        name: 'Pancake Chainlink settlement oracle',
        ok: true,
        price: oracle.price,
        updatedAt: oracle.updatedAt,
        latencyMs: Date.now() - started,
        error: !oracle.fresh
          ? 'Oracle value is older than the 5m reference validity window.'
          : (!oracle.signalFresh ? 'Oracle is valid as a reference but did not update in the last 60 seconds; excluded from minute-level scoring.' : undefined)
      },
      oracle
    }
  } catch (error) {
    const failures = error instanceof AggregateError
      ? error.errors.map(errorMessage).slice(0, 3)
      : [errorMessage(error)]
    return {
      status: {
        name: 'Pancake Chainlink settlement oracle',
        ok: false,
        latencyMs: Date.now() - started,
        error: failures.join('; ').slice(0, 220) || 'No BNB Chain RPC responded.'
      },
      oracle: null
    }
  }
}

const aggregateFiveMinute = (candles: Candle[]) => {
  const groups = new Map<number, Candle[]>()
  for (const candle of candles) {
    const bucket = Math.floor(candle.openTime / FIVE_MINUTES_MS) * FIVE_MINUTES_MS
    const group = groups.get(bucket) ?? []
    group.push(candle)
    groups.set(bucket, group)
  }

  const aggregated: Candle[] = []
  for (const [bucket, group] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    group.sort((a, b) => a.openTime - b.openTime)
    if (group.length !== 5) continue
    const contiguous = group.every(
      (candle, index) => candle.openTime === bucket + index * MINUTE_MS
    )
    if (!contiguous) continue
    const last = group[group.length - 1]
    if (last.closeTime >= Date.now()) continue
    aggregated.push({
      openTime: bucket,
      open: group[0].open,
      high: Math.max(...group.map((candle) => candle.high)),
      low: Math.min(...group.map((candle) => candle.low)),
      close: last.close,
      volume: group.reduce((sum, candle) => sum + candle.volume, 0),
      closeTime: bucket + FIVE_MINUTES_MS - 1
    })
  }
  return aggregated
}

const toRawKline = (candle: Candle): RawKline => [
  candle.openTime,
  String(candle.open),
  String(candle.high),
  String(candle.low),
  String(candle.close),
  String(candle.volume),
  candle.closeTime
]

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  if (!sorted.length) return 0
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const buildMarket = (
  symbol: MarketSymbol,
  providers: ProviderCandles[],
  coinGeckoQuote: SpotQuote,
  coinMarketCapQuote: SpotQuote,
  oracle: OracleStatus,
  coinGeckoStatus: { name: string; ok: boolean; error?: string },
  coinMarketCapStatus: { name: string; ok: boolean; error?: string }
) => {
  const now = Date.now()
  const validCandleProviders = providers
    .filter((provider) => provider.ok && provider.candles && provider.candles.length >= 320)
    .sort((a, b) => {
      const timeDifference = (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
      if (Math.abs(timeDifference) > 5_000) return timeDifference
      const priority = (name: string) =>
        name.startsWith('Bybit') ? 0 :
        name.startsWith('Gate.io') ? 1 :
        name.startsWith('KuCoin') ? 2 :
        name.startsWith('OKX') ? 3 : 4
      return priority(a.name) - priority(b.name)
    })

  const selected = validCandleProviders[0]
  const sourceCandles = selected?.candles ?? []
  const oneMinute = sourceCandles.slice(-RETURN_CANDLE_COUNT)
  const fiveMinute = aggregateFiveMinute(sourceCandles).slice(-RETURN_CANDLE_COUNT)
  const references: Array<{ name: string; price: number }> = []

  for (const provider of providers) {
    if (
      provider.ok &&
      Number.isFinite(provider.price) &&
      provider.price! > 0 &&
      provider.updatedAt &&
      now - provider.updatedAt <= MAX_CANDLE_AGE_MS
    ) references.push({ name: provider.name, price: provider.price! })
  }

  if (
    coinGeckoQuote &&
    coinGeckoQuote.price > 0 &&
    now - coinGeckoQuote.updatedAt <= MAX_QUOTE_AGE_MS
  ) references.push({ name: 'CoinGecko spot quote', price: coinGeckoQuote.price })

  if (
    coinMarketCapQuote &&
    coinMarketCapQuote.price > 0 &&
    now - coinMarketCapQuote.updatedAt <= MAX_QUOTE_AGE_MS
  ) references.push({ name: 'CoinMarketCap spot quote', price: coinMarketCapQuote.price })

  if (symbol === 'BNBUSDT' && oracle?.signalFresh) {
    references.push({ name: 'Pancake Chainlink settlement oracle', price: oracle.price })
  }

  const consensusPrice = median(references.map((item) => item.price))
  const maxDeviationPct = consensusPrice > 0
    ? Math.max(...references.map((item) => Math.abs(item.price / consensusPrice - 1) * 100))
    : null
  const enoughReferences = references.length >= 2
  const pricesAgree = maxDeviationPct !== null && maxDeviationPct <= MAX_PRICE_DEVIATION_PCT
  const enoughCandles = oneMinute.length >= 60 && fiveMinute.length >= 60
  const qualityOk = Boolean(selected && enoughCandles && enoughReferences && pricesAgree)

  let qualityMessage = ''
  if (!selected) qualityMessage = 'No fresh 1m candle provider succeeded (Bybit, Gate.io, KuCoin, OKX, or optional CoinMarketCap OHLCV).'
  else if (!enoughCandles) qualityMessage = `Insufficient closed candles: 1m=${oneMinute.length}, 5m=${fiveMinute.length}.`
  else if (!enoughReferences) qualityMessage = `Only ${references.length} independent fresh price source(s) are available; at least 2 are required.`
  else if (!pricesAgree) qualityMessage = `Market sources disagree by up to ${maxDeviationPct?.toFixed(3)}%; maximum allowed is ${MAX_PRICE_DEVIATION_PCT}%.`

  const status: ProviderStatus[] = providers.map(({ candles: _candles, ...item }) => item)
  status.push({
    name: 'CoinGecko spot quote',
    ok: Boolean(coinGeckoQuote && now - coinGeckoQuote.updatedAt <= MAX_QUOTE_AGE_MS),
    price: coinGeckoQuote?.price,
    updatedAt: coinGeckoQuote?.updatedAt,
    latencyMs: 0,
    error: coinGeckoQuote
      ? (now - coinGeckoQuote.updatedAt <= MAX_QUOTE_AGE_MS ? undefined : 'CoinGecko quote is stale.')
      : (coinGeckoStatus.error || 'CoinGecko quote unavailable.')
  })
  status.push({
    name: 'CoinMarketCap spot quote',
    ok: Boolean(coinMarketCapQuote && now - coinMarketCapQuote.updatedAt <= MAX_QUOTE_AGE_MS),
    price: coinMarketCapQuote?.price,
    updatedAt: coinMarketCapQuote?.updatedAt,
    latencyMs: 0,
    error: coinMarketCapQuote
      ? (now - coinMarketCapQuote.updatedAt <= MAX_QUOTE_AGE_MS ? undefined : 'CoinMarketCap quote is stale.')
      : (coinMarketCapStatus.error || 'CoinMarketCap quote unavailable.')
  })

  return {
    candles: {
      '1m': oneMinute.map(toRawKline),
      '5m': fiveMinute.map(toRawKline)
    },
    selectedSource: selected?.name ?? null,
    sourceStatus: status,
    referenceCount: references.length,
    consensusPrice: consensusPrice || null,
    maxDeviationPct,
    quality: { ok: qualityOk, message: qualityMessage }
  }
}

let cachedPayload: any = null
let cachedAt = 0
let inFlight: Promise<any> | null = null

const buildPayload = async () => {
  const [marketResults, coinGecko, coinMarketCap, oracleResult] = await Promise.all([
    Promise.all(SYMBOLS.map(async (symbol) => {
      const [bybit, gate, kucoin, okx, coinMarketCapCandles] = await Promise.all([
        captureCandles('Bybit Spot 1m', () => fetchBybitCandles(symbol)),
        captureCandles('Gate.io Spot 1m', () => fetchGateCandles(symbol)),
        captureCandles('KuCoin Spot 1m', () => fetchKuCoinCandles(symbol)),
        captureCandles('OKX Spot 1m', () => fetchOkxCandles(symbol)),
        captureCandles('CoinMarketCap OHLCV 1m (Enterprise)', () => fetchCoinMarketCapCandles(symbol))
      ])
      return [symbol, [bybit, gate, kucoin, okx, coinMarketCapCandles] as ProviderCandles[]] as const
    })),
    fetchCoinGeckoQuotes(),
    fetchCoinMarketCapQuotes(),
    fetchPancakeOracle()
  ])

  const marketMap = Object.fromEntries(
    marketResults.map(([symbol, providers]) => [
      symbol,
      buildMarket(
        symbol,
        providers,
        coinGecko.quotes[symbol],
        coinMarketCap.quotes[symbol],
        oracleResult.oracle,
        coinGecko,
        coinMarketCap
      )
    ])
  ) as Record<MarketSymbol, ReturnType<typeof buildMarket>>

  return {
    generatedAt: Date.now(),
    markets: marketMap,
    oracle: oracleResult.oracle,
    oracleStatus: oracleResult.status,
    coinGeckoStatus: {
      name: 'CoinGecko spot quotes',
      ok: coinGecko.ok,
      latencyMs: coinGecko.latencyMs,
      error: coinGecko.error
    },
    coinMarketCapStatus: {
      name: 'CoinMarketCap spot quotes',
      ok: coinMarketCap.ok,
      latencyMs: coinMarketCap.latencyMs,
      error: coinMarketCap.error
    },
    providerNote: 'All public market data and Chainlink RPC requests are fetched by this Vercel server function. The browser only receives the normalized analysis payload.'
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'GET') return jsonResponse({ error: 'Method not allowed. Use GET.' }, 405)
    const url = new URL(request.url)
    if (url.pathname !== '/api/market-data') return jsonResponse({ error: 'Not found.' }, 404)

    if (cachedPayload && Date.now() - cachedAt < CACHE_MS) {
      return jsonResponse(cachedPayload)
    }
    if (!inFlight) inFlight = buildPayload()

    try {
      const payload = await inFlight
      cachedPayload = payload
      cachedAt = Date.now()
      return jsonResponse(payload)
    } catch (error) {
      console.error('Server-side market-data aggregation failed:', error)
      return jsonResponse({ error: 'Server-side market-data aggregation failed.', details: errorMessage(error).slice(0, 240) }, 502)
    } finally {
      inFlight = null
    }
  }
}
