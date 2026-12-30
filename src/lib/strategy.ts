// Pure strategy and risk rules (no network, no UI) so they can be tested alone.

export interface BetRecord {
  epoch: number
  address: string
  direction: 'Bullish' | 'Bearish'
  amount: number // BNB
  paper: boolean
  time: number // ms
  status: 'pending' | 'won' | 'lost' | 'refund'
  profit: number // BNB, excluding gas
  claimed?: boolean
}

// Seconds before lock in which the bot may enter. Entering late means the pool
// ratio is closer to final. A phone approval needs more time than local signing.
export const ENTRY_WINDOW = {
  privatekey: { min: 8, max: 30 },
  walletconnect: { min: 25, max: 75 }
}

export const isInEntryWindow = (
  secondsToLock: number,
  window: { min: number; max: number }
) => secondsToLock >= window.min && secondsToLock <= window.max

// Payout multiplier if our side wins, counting our own stake in the pool.
export const estimatePayout = (
  total: number,
  side: number,
  stake: number,
  feeRate: number
) => ((total + stake) * (1 - feeRate)) / (side + stake)

const dayKey = (time: number) => new Date(time).toDateString()

export const riskStop = (
  history: BetRecord[],
  options: {
    paper: boolean
    stake: number
    dailyLossLimit: number
    maxLossStreak: number
    now: number
  }
): string | null => {
  const today = history.filter(
    (bet) =>
      bet.paper === options.paper && dayKey(bet.time) === dayKey(options.now)
  )

  let streak = 0
  for (const bet of today) {
    if (bet.status === 'lost') streak += 1
    else if (bet.status === 'won') streak = 0
  }

  if (streak >= options.maxLossStreak) {
    return `${streak} losses in a row today. Stopped until tomorrow.`
  }

  // Open bets are counted as if already lost.
  const worstCaseLoss = today.reduce(
    (loss, bet) =>
      loss + (bet.status === 'pending' ? bet.amount : -bet.profit),
    0
  )

  if (worstCaseLoss + options.stake > options.dailyLossLimit + 1e-9) {
    return `Next bet could exceed the daily loss limit of ${options.dailyLossLimit} BNB.`
  }

  return null
}

export const summarize = (history: BetRecord[], paper: boolean) => {
  const bets = history.filter((bet) => bet.paper === paper)
  const won = bets.filter((bet) => bet.status === 'won')
  const lost = bets.filter((bet) => bet.status === 'lost')
  const decided = won.length + lost.length

  return {
    decided,
    won: won.length,
    lost: lost.length,
    winRate: decided ? won.length / decided : null,
    profit: bets.reduce((total, bet) => total + bet.profit, 0)
  }
}

export const settleBet = (
  bet: BetRecord,
  round: {
    oracleCalled: boolean
    lockPrice: number
    closePrice: number
    closeTimestamp: number
    total: number
    bull: number
    bear: number
  },
  options: { bufferSeconds: number; feeRate: number; nowSeconds: number }
): BetRecord => {
  if (!round.oracleCalled) {
    return options.nowSeconds > round.closeTimestamp + options.bufferSeconds
      ? { ...bet, status: 'refund', profit: 0 }
      : bet
  }

  const bullish = bet.direction === 'Bullish'
  // A tie goes to the treasury, so it counts as a loss for both sides.
  const won = bullish
    ? round.closePrice > round.lockPrice
    : round.closePrice < round.lockPrice

  if (!won) return { ...bet, status: 'lost', profit: -bet.amount }

  // A paper stake is not in the on-chain pool, so add it.
  const extra = bet.paper ? bet.amount : 0
  const payout = estimatePayout(
    round.total,
    bullish ? round.bull : round.bear,
    extra,
    options.feeRate
  )

  return { ...bet, status: 'won', profit: bet.amount * (payout - 1) }
}

export const MIN_BETS_TO_JUDGE = 200

// Is the win rate clearly above what the payouts need? Gas is not included.
export const judgeEdge = (history: BetRecord[], paper: boolean) => {
  const bets = history.filter((bet) => bet.paper === paper)
  const won = bets.filter((bet) => bet.status === 'won')
  const n = won.length + bets.filter((bet) => bet.status === 'lost').length
  if (!won.length) return null

  const averagePayout =
    won.reduce((sum, bet) => sum + 1 + bet.profit / bet.amount, 0) / won.length
  const breakEven = 1 / averagePayout

  // Lower end of the 95% Wilson interval: allows for lucky streaks.
  const p = won.length / n
  const z = 1.96
  const low =
    (p +
      (z * z) / (2 * n) -
      z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) /
    (1 + (z * z) / n)

  const verdict =
    n < MIN_BETS_TO_JUDGE
      ? `Not enough data (${n} of ${MIN_BETS_TO_JUDGE} bets)`
      : low > breakEven
      ? 'Above break-even so far (not a guarantee)'
      : 'No proven edge'

  return { breakEven, low, verdict }
}
