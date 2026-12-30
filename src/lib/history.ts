import { formatEther } from '@ethersproject/units'
import { BigNumber } from 'ethers'

import { historyAtom } from './atoms'
import { createPancakePredictionContract } from './pancake-prediction-contract-config'
import { readProvider } from './signer'
import { BetRecord, settleBet } from './strategy'

const MAX_RECORDS = 500

const sameBet = (a: BetRecord, b: BetRecord) =>
  a.epoch === b.epoch && a.paper === b.paper && a.address === b.address

export const addBet = (bet: BetRecord) =>
  historyAtom.set(
    [...historyAtom.get().filter((item) => !sameBet(item, bet)), bet].slice(
      -MAX_RECORDS
    )
  )

export const removeBet = (bet: BetRecord) =>
  historyAtom.set(historyAtom.get().filter((item) => !sameBet(item, bet)))

export const markClaimed = (address: string, epochs: number[]) =>
  historyAtom.set(
    historyAtom
      .get()
      .map((bet) =>
        !bet.paper && bet.address === address && epochs.includes(bet.epoch)
          ? { ...bet, claimed: true }
          : bet
      )
  )

const toBnb = (value: BigNumber) => Number(formatEther(value))

export const settlePendingBets = async () => {
  const pending = historyAtom.get().filter((bet) => bet.status === 'pending')
  if (!pending.length) return

  const contract = createPancakePredictionContract(readProvider)
  const [fee, bufferSeconds, block] = await Promise.all([
    contract.treasuryFee(),
    contract.bufferSeconds(),
    readProvider.getBlock('latest')
  ])

  for (const bet of pending) {
    const round = await contract.rounds(bet.epoch)
    const closeTimestamp = round.closeTimestamp.toNumber()
    if (block.timestamp <= closeTimestamp) continue

    // A real bet whose transaction never made it on chain is dropped.
    if (!bet.paper) {
      const { amount } = await contract.ledger(bet.epoch, bet.address)
      if (amount.isZero()) {
        removeBet(bet)
        continue
      }
    }

    const settled = settleBet(
      bet,
      {
        oracleCalled: round.oracleCalled,
        lockPrice: round.lockPrice.toNumber(),
        closePrice: round.closePrice.toNumber(),
        closeTimestamp,
        total: toBnb(round.totalAmount),
        bull: toBnb(round.bullAmount),
        bear: toBnb(round.bearAmount)
      },
      {
        bufferSeconds: bufferSeconds.toNumber(),
        feeRate: fee.toNumber() / 10000,
        nowSeconds: block.timestamp
      }
    )

    if (settled !== bet) addBet(settled)
  }
}
