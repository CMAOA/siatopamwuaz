// Online logistic regression: predict a round first, then learn from its result.
export interface LearnerState {
  weights: number[]
  samples: number
  trainedAt: number
}

export const MIN_TRAINING_SAMPLES = 40
const MAX_MODEL_AGE_MS = 20 * 60_000
const STORAGE_KEY = 'onlineLearner'
const RATE = 0.05
const DECAY = 0.01

export const createLearner = (): LearnerState => ({
  weights: Array(7).fill(0),
  samples: 0,
  trainedAt: 0
})

type Part = { score: number; rsi: number; volumeRatio: number } | null | undefined

export const toFeatures = (bnb1: Part, bnb5: Part, btc: number, eth: number) => [
  1,
  bnb1?.score ?? 0,
  bnb5?.score ?? 0,
  btc,
  eth,
  ((bnb1?.rsi ?? 50) - 50) / 50,
  Math.max(-1, Math.min(1, (bnb1?.volumeRatio ?? 1) - 1)) * Math.sign(bnb1?.score ?? 0)
]

export const probabilityUp = (state: LearnerState, x: number[]) =>
  1 / (1 + Math.exp(-x.reduce((sum, value, i) => sum + value * state.weights[i], 0)))

export const learn = (state: LearnerState, x: number[], up: boolean): LearnerState => {
  const error = (up ? 1 : 0) - probabilityUp(state, x)
  return {
    weights: state.weights.map((w, i) => w * (1 - RATE * DECAY) + RATE * error * x[i]),
    samples: state.samples + 1,
    trainedAt: state.trainedAt
  }
}

export const saveLearner = (state: LearnerState) => {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...state, trainedAt: Date.now() }))
  } catch {
    // Storage unavailable: live signals stay blocked.
  }
}

// Returns null when there is no recent, sufficiently trained model.
export const loadLearner = (): LearnerState | null => {
  try {
    const state = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as LearnerState | null
    return state &&
      state.samples >= MIN_TRAINING_SAMPLES &&
      Date.now() - state.trainedAt < MAX_MODEL_AGE_MS
      ? state
      : null
  } catch {
    return null
  }
}
