import { formatEther } from '@ethersproject/units'
import { useStore } from '@nanostores/react'
import { GearIcon } from '@radix-ui/react-icons'
import { constants } from 'ethers'
import { useEffect } from 'react'
import { useBalance, useContractRead } from 'wagmi'

import {
  addressAtom,
  BACKTEST_MODEL_VERSION,
  backtestGateMinScoreAtom,
  backtestGateModelVersionAtom,
  backtestGatePassedAtom,
  minScoreAtom,
  betAmountAtom,
  botEnabledAtom,
  historyAtom,
  isAddressZeroAtom,
  paperModeAtom
} from '~/lib/atoms'
import { openExternal } from '~/lib/open-external'
import {
  PANCAKE_PREDICTION_URL,
  pancakePredictionContractConfig
} from '~/lib/pancake-prediction-contract-config'
import { judgeEdge, summarize } from '~/lib/strategy'
import { shortenAddress } from '~/lib/utils'

export default function Stats() {
  const botEnabled = useStore(botEnabledAtom)
  const betAmount = useStore(betAmountAtom)
  const address = useStore(addressAtom)
  const isAddressZero = useStore(isAddressZeroAtom)
  const paper = useStore(paperModeAtom) === 'true'
  const history = useStore(historyAtom)
  const gatePassed = useStore(backtestGatePassedAtom)
  const gateMinScore = useStore(backtestGateMinScoreAtom)
  const gateModelVersion = useStore(backtestGateModelVersionAtom)
  const currentMinScore = useStore(minScoreAtom)
  const gateIsCurrent =
    gatePassed === 'true' &&
    gateMinScore === currentMinScore &&
    gateModelVersion === BACKTEST_MODEL_VERSION
  const paperResults = summarize(history, true)
  const realResults = summarize(history, false)
  const paperEdge = judgeEdge(history, true)
  const realEdge = judgeEdge(history, false)

  const copyCsv = () => {
    const rows = history.map((bet) =>
      [
        bet.epoch,
        new Date(bet.time).toISOString(),
        bet.paper ? 'paper' : 'real',
        bet.direction,
        bet.amount,
        bet.status,
        bet.profit
      ].join(',')
    )
    navigator.clipboard
      .writeText(
        ['epoch,time,mode,direction,amount,status,profit', ...rows].join('\n')
      )
      .catch(console.error)
  }

  const balanceQuery = useBalance({
    address,
    enabled: !isAddressZero
  })

  const currentEpochQuery = useContractRead({
    ...pancakePredictionContractConfig,
    functionName: 'currentEpoch'
  })

  const currentEpochUserInfoQuery = useContractRead({
    ...pancakePredictionContractConfig,
    functionName: 'ledger',
    args: [currentEpochQuery.data ?? constants.Zero, address],
    enabled: currentEpochQuery.data !== undefined
  })

  useEffect(() => {
    const intervalId = setInterval(() => {
      balanceQuery.refetch()
      currentEpochQuery.refetch().then(() => {
        currentEpochUserInfoQuery.refetch()
      })
    }, 15000)

    return () => clearInterval(intervalId)
  }, [balanceQuery, currentEpochQuery, currentEpochUserInfoQuery])

  return (
    <div className="stats stats-vertical w-full border border-gray-700">
      <div className="stat">
        <div className="stat-title">Current Status</div>
        <div className="stat-value">{botEnabled ? 'Enabled' : 'Disabled'}</div>
        <div className="stat-desc font-bold text-secondary">
          {botEnabled ? (
            <div className="flex items-center space-x-1">
              <GearIcon className="animate-spin" />
              <span>
                {paper
                  ? 'PAPER MODE: NO TRANSACTIONS ARE SENT'
                  : gateIsCurrent
                  ? 'LIVE BETTING GATE PASSED. CLAIM MONITOR IS ACTIVE.'
                  : 'NEW LIVE BETS BLOCKED UNTIL THE HOLDOUT TEST PASSES. CLAIM MONITOR IS ACTIVE.'}
              </span>
            </div>
          ) : !paper && isAddressZero ? (
            'CLICK ON [CONNECT WALLET]'
          ) : (
            'CLICK ON [START] TO START THE BOT'
          )}
        </div>
      </div>

      <div className="stat">
        <div className="stat-title">Paper mode win rate</div>
        <div className="stat-value">
          {paperResults.winRate === null
            ? 'No data yet'
            : `${(paperResults.winRate * 100).toFixed(1)}% wins`}
        </div>
        <div className="stat-desc">
          {paperResults.won} won / {paperResults.lost} lost, net{' '}
          {paperResults.profit.toFixed(4)} BNB (simulated; gas excluded)
        </div>
        {paperEdge && (
          <div className="stat-desc whitespace-normal font-bold">
            Break-even needs {(paperEdge.breakEven * 100).toFixed(1)}% wins.{' '}
            {paperEdge.verdict}.
          </div>
        )}
      </div>

      <div className="stat">
        <div className="stat-title">Real mode win rate</div>
        <div className="stat-value">
          {realResults.winRate === null
            ? 'No data yet'
            : `${(realResults.winRate * 100).toFixed(1)}% wins`}
        </div>
        <div className="stat-desc">
          {realResults.won} won / {realResults.lost} lost, net{' '}
          {realResults.profit.toFixed(4)} BNB (gas not included)
        </div>
        {realEdge && (
          <div className="stat-desc whitespace-normal font-bold">
            Break-even needs {(realEdge.breakEven * 100).toFixed(1)}% wins.{' '}
            {realEdge.verdict}.
          </div>
        )}
        <button
          className="btn-link btn-xs btn self-start px-0"
          onClick={copyCsv}
        >
          Copy history as CSV
        </button>
      </div>

      <div className="stat">
        <div className="stat-title">Bet Amount</div>
        <div className="stat-value">{betAmount} BNB</div>
      </div>

      <div className="stat">
        <div className="stat-title">Address</div>
        <div className="stat-value">{shortenAddress(address)}</div>
      </div>

      <div className="stat">
        <div className="stat-title">Balance</div>
        <div className="stat-value">
          {isAddressZero
            ? '—'
            : balanceQuery.isLoading
            ? 'Loading…'
            : balanceQuery.isError
            ? 'Unavailable'
            : Number(balanceQuery.data?.formatted ?? '0').toFixed(6)}{' '}
          {!isAddressZero && !balanceQuery.isError ? 'BNB' : ''}
        </div>
      </div>

      <div className="stat">
        <div className="stat-title">Automatic reward claim</div>
        <div className="stat-value text-base">
          {paper ? 'Disabled in paper mode' : 'Checking while app is open'}
        </div>
        <div className="stat-desc whitespace-normal">
          Winning rewards are checked every 30 seconds while this app is open and paper mode is off, even when betting is stopped. The local wallet must be unlocked; WalletConnect claims still need phone approval. This app has no secondary-wallet payout or post-claim transfer step.
        </div>
      </div>

      <div className="stat">
        <div className="stat-title">
          Round #{currentEpochQuery.data?.toNumber()}
        </div>
        <div className="stat-value">
          {formatEther(currentEpochUserInfoQuery.data?.amount ?? 0)} BNB
        </div>
        <div className="stat-desc">
          {currentEpochUserInfoQuery.data?.amount.isZero()
            ? 'Direction will be shown here'
            : currentEpochUserInfoQuery.data?.position === 0
            ? 'Bull'
            : 'Bear'}
        </div>
      </div>

      <button
        className="btn-link btn-sm btn"
        onClick={() => openExternal(PANCAKE_PREDICTION_URL)}
      >
        Open pancake.xyz/prediction
      </button>
    </div>
  )
}
