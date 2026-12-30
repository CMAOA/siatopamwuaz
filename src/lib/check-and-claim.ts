import { BigNumber, constants, utils } from 'ethers'

import { addressAtom, historyAtom, walletTypeAtom } from './atoms'
import { markClaimed } from './history'
import { notify } from './notify'
import { createPancakePredictionContract, pancakePredictionContractConfig } from './pancake-prediction-contract-config'
import { createSigner, readProvider } from './signer'

// Avoids spamming the phone after a rejected or failed claim.
const RETRY_DELAY_MS = 5 * 60 * 1000
let retryAfter = 0

export const checkAndClaim = async () => {
  if (Date.now() < retryAfter) return

  const address = addressAtom.get()
  if (!address || utils.getAddress(address) === constants.AddressZero) return

  const contract = createPancakePredictionContract(readProvider)
  const currentEpoch = (await contract.currentEpoch()).toNumber()

  // Last five rounds, plus older wins this app knows are still unclaimed.
  const candidates = new Set<number>()
  for (let i = 1; i <= 5; i++) candidates.add(currentEpoch - i)
  for (const bet of historyAtom.get()) {
    if (
      !bet.paper &&
      !bet.claimed &&
      bet.address === address &&
      (bet.status === 'won' || bet.status === 'refund')
    ) {
      candidates.add(bet.epoch)
    }
  }

  const claimableEpochs: BigNumber[] = []

  for (const epoch of candidates) {
    try {
      const [claimable, refundable, { claimed, amount }] = await Promise.all([
        contract.claimable(epoch, address),
        contract.refundable(epoch, address),
        contract.ledger(epoch, address)
      ])

      if (claimed) markClaimed(address, [epoch])
      else if (amount.gt(0) && (claimable || refundable)) {
        claimableEpochs.push(BigNumber.from(epoch))
      }
    } catch (error) {
      // One failed read must not prevent the other winning rounds from being claimed.
      console.warn(`Could not check claim status for Pancake round ${epoch}`, error)
    }
  }

  if (!claimableEpochs.length) return

  retryAfter = Date.now() + RETRY_DELAY_MS
  const signer = await createSigner()
  const signerAddress = utils.getAddress(await signer.getAddress())
  if (signerAddress !== utils.getAddress(address)) {
    throw new Error('Claim blocked: signing wallet does not match the wallet that placed the bet.')
  }

  const claimContract = createPancakePredictionContract(signer)
  if (utils.getAddress(claimContract.address) !== utils.getAddress(pancakePredictionContractConfig.address)) {
    throw new Error('Claim blocked: unexpected Pancake Prediction contract address.')
  }

  if (walletTypeAtom.get() === 'walletconnect') {
    notify('Approve the Pancake reward claim in your wallet.')
  }

  // This is the only payout action in the app. Pancake's claim(epoch[])
  // pays the claimant (msg.sender); it has no recipient parameter. There is
  // deliberately no second-wallet transfer/withdraw call after claiming.
  let timer: ReturnType<typeof setTimeout> | undefined
  const tx = await Promise.race([
    claimContract.claim(claimableEpochs),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('Claim was not approved in time.')),
        60000
      )
    })
  ]).finally(() => clearTimeout(timer))

  await tx.wait()
  markClaimed(
    address,
    claimableEpochs.map((epoch) => epoch.toNumber())
  )
  retryAfter = 0

  return 'Successfully Claimed'
}
