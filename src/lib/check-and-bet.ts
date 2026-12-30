import { formatEther, parseEther } from '@ethersproject/units'
import { constants, utils } from 'ethers'

import {
  addressAtom,
  BACKTEST_MODEL_VERSION,
  backtestGateMinScoreAtom,
  backtestGateModelVersionAtom,
  backtestGatePassedAtom,
  betAmountAtom,
  botEnabledAtom,
  dailyLossLimitAtom,
  historyAtom,
  maxLossStreakAtom,
  minPayoutAtom,
  minScoreAtom,
  paperModeAtom,
  walletTypeAtom
} from './atoms'
import { calculateIsBullish } from './calculate-is-bullish'
import { addBet, removeBet } from './history'
import { notify } from './notify'
import { createPancakePredictionContract } from './pancake-prediction-contract-config'
import { createSigner, readProvider } from './signer'
import {
  BetRecord,
  ENTRY_WINDOW,
  estimatePayout,
  isInEntryWindow,
  riskStop
} from './strategy'

// One phone request per round, even if the user rejects it.
let lastRequestedEpoch = 0

export class RiskLimitReached extends Error {}

export const checkAndBet = async () => {
  const paper = paperModeAtom.get() === 'true'
  const address = paper ? constants.AddressZero : addressAtom.get()
  const window = ENTRY_WINDOW[paper ? 'privatekey' : walletTypeAtom.get()]
  const contract = createPancakePredictionContract(readProvider)

  const epoch = await contract.currentEpoch()
  const [round, block] = await Promise.all([
    contract.rounds(epoch),
    readProvider.getBlock('latest')
  ])
  const lockTimestamp = round.lockTimestamp.toNumber()
  // Chain time plus local elapsed time, so a wrong computer clock is harmless.
  const readAt = Date.now()
  const secondsLeft = () =>
    lockTimestamp - block.timestamp - Math.floor((Date.now() - readAt) / 1000)

  if (!isInEntryWindow(lockTimestamp - block.timestamp, window)) return

  const alreadyRecorded = historyAtom
    .get()
    .some(
      (bet) =>
        bet.epoch === epoch.toNumber() &&
        bet.paper === paper &&
        bet.address === address
    )
  if (alreadyRecorded) return

  if (!paper) {
    // Do not risk live funds until a current-model, same-threshold backtest has
    // a sufficiently strong out-of-sample lower confidence bound.
    const gateIsCurrent =
      backtestGatePassedAtom.get() === 'true' &&
      backtestGateMinScoreAtom.get() === minScoreAtom.get() &&
      backtestGateModelVersionAtom.get() === BACKTEST_MODEL_VERSION
    if (!gateIsCurrent) return

    if (lastRequestedEpoch === epoch.toNumber()) return
    const { amount } = await contract.ledger(epoch, address)
    if (amount.gt(0)) return
  }

  const stake = Number(betAmountAtom.get())
  const stop = riskStop(historyAtom.get(), {
    paper,
    stake,
    dailyLossLimit: Number(dailyLossLimitAtom.get()),
    maxLossStreak: Number(maxLossStreakAtom.get()),
    now: Date.now()
  })
  if (stop) throw new RiskLimitReached(stop)

  const signal = await calculateIsBullish()
  if (!signal) return

  const bullish = signal.direction === 'Bullish'
  const [latest, fee] = await Promise.all([
    contract.rounds(epoch),
    contract.treasuryFee()
  ])
  const payout = estimatePayout(
    Number(formatEther(latest.totalAmount)),
    Number(formatEther(bullish ? latest.bullAmount : latest.bearAmount)),
    stake,
    fee.toNumber() / 10000
  )
  if (payout < Number(minPayoutAtom.get())) return

  // The user may have pressed Stop, or time may have run out meanwhile.
  if (!botEnabledAtom.get() || secondsLeft() < window.min) return

  const record: BetRecord = {
    epoch: epoch.toNumber(),
    address,
    direction: signal.direction,
    amount: stake,
    paper,
    time: Date.now(),
    status: 'pending',
    profit: 0
  }
  const summary = `Epoch ${epoch}: ${signal.direction}, ${stake} BNB, estimated payout ${payout.toFixed(2)}x.`

  if (paper) {
    addBet(record)
    return `[PAPER] ${summary}`
  }

  lastRequestedEpoch = epoch.toNumber()
  const signer = await createSigner()
  const signerAddress = utils.getAddress(await signer.getAddress())
  if (signerAddress !== utils.getAddress(address)) {
    throw new Error('Bet blocked: signing wallet does not match the selected wallet.')
  }

  const betContract = createPancakePredictionContract(signer)
  if (utils.getAddress(betContract.address) !== utils.getAddress(contract.address)) {
    throw new Error('Bet blocked: unexpected Pancake Prediction contract address.')
  }

  if (walletTypeAtom.get() === 'walletconnect') {
    notify(`Approve the bet in your wallet now. ${summary}`)
  }

  const request = betContract
    [bullish ? 'betBull' : 'betBear'](epoch, {
      value: parseEther(betAmountAtom.get())
    })
    .then((tx) => {
      // Recorded here so a late approval is still tracked.
      addBet(record)
      return tx
    })

  let timer: ReturnType<typeof setTimeout> | undefined
  const tx = await Promise.race([
    request,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('Not approved before the round locked.')),
        Math.max(secondsLeft(), 1) * 1000
      )
    })
  ]).finally(() => clearTimeout(timer))

  try {
    await tx.wait()
  } catch (error) {
    if ((error as { code?: string }).code === 'CALL_EXCEPTION') {
      removeBet(record)
    }
    throw error
  }

  return summary
}
