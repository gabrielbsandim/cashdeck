import { Money } from '@/money/money'

// A null amount is a guide whose month has no revenue to estimate it from.
export type TaxEstimate = { guide: 'DAS' | 'INSS'; amount: Money | null }

export type TaxReserveInput = {
  balance: Money
  estimates: readonly TaxEstimate[]
  taxBills: readonly Money[]
  // Guides already paid: the balance has dropped, so they only cancel.
  paidTaxBills?: readonly Money[]
  otherBills: readonly Money[]
}

export type TaxReserveResult = {
  needed: Money
  shortfall: Money
  // An estimate of unknown amount that no registered guide stands for.
  unknownLeft: boolean
}

const total = (values: readonly Money[]) =>
  values.reduce((sum, value) => sum.add(value), Money.zero())

const distance = (a: Money, b: Money) => {
  const gap = a.subtract(b)
  return gap.isNegative() ? gap.negate() : gap
}

function nearestKnown(open: readonly TaxEstimate[], bill: Money): number {
  let best = -1
  open.forEach((estimate, index) => {
    const current = open[best]?.amount
    if (!estimate.amount) {
      return
    }
    if (
      !current ||
      distance(estimate.amount, bill).compare(distance(current, bill)) < 0
    ) {
      best = index
    }
  })
  return best
}

// The DAS is the largest guide in a normal month, so an unknown estimate
// stands for a bill above every known one still open.
function matchIndex(open: readonly TaxEstimate[], bill: Money): number {
  const unknown = open.findIndex(estimate => estimate.amount === null)
  const aboveKnown = open.every(
    estimate => !estimate.amount || bill.compare(estimate.amount) > 0,
  )
  if (unknown >= 0 && aboveKnown) {
    return unknown
  }
  return nearestKnown(open, bill)
}

// A registered guide replaces the estimate it stands for, so a guide is never
// counted twice. Larger bills pick first, which keeps the match order free.
export function taxReserveShortfall(input: TaxReserveInput): TaxReserveResult {
  const open = [...input.estimates]
  const guides = [
    ...input.taxBills.map(amount => ({ amount, paid: false })),
    ...(input.paidTaxBills ?? []).map(amount => ({ amount, paid: true })),
  ].sort((a, b) => b.amount.compare(a.amount))
  for (const guide of guides) {
    const index = matchIndex(open, guide.amount)
    if (index >= 0) {
      open.splice(index, 1)
    }
  }
  const estimated = open.flatMap(estimate =>
    estimate.amount ? [estimate.amount] : [],
  )
  const needed = total([...input.taxBills, ...estimated, ...input.otherBills])
  const gap = needed.subtract(input.balance)
  return {
    needed,
    shortfall: gap.isPositive() ? gap : Money.zero(),
    unknownLeft: open.some(estimate => estimate.amount === null),
  }
}
