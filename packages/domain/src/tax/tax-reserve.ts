import { Money } from '@/money/money'

// A null amount is a guide whose month has no revenue to estimate it from.
export type TaxEstimate = { guide: 'DAS' | 'INSS'; amount: Money | null }

export type TaxReserveInput = {
  balance: Money
  estimates: readonly TaxEstimate[]
  taxBills: readonly Money[]
  otherBills: readonly Money[]
}

const total = (values: readonly Money[]) =>
  values.reduce((sum, value) => sum.add(value), Money.zero())

const distance = (a: Money, b: Money) => {
  const gap = a.subtract(b)
  return gap.isNegative() ? gap.negate() : gap
}

function nearestIndex(open: readonly TaxEstimate[], bill: Money): number {
  const unknown = open.findIndex(estimate => estimate.amount === null)
  if (unknown >= 0) {
    return unknown
  }
  let best = -1
  open.forEach((estimate, index) => {
    const amount = estimate.amount as Money
    const current = open[best]?.amount
    if (
      !current ||
      distance(amount, bill).compare(distance(current, bill)) < 0
    ) {
      best = index
    }
  })
  return best
}

// A registered guide replaces the estimate it stands for, so a guide is never
// counted twice. Larger bills pick first, which keeps the match order free.
export function taxReserveShortfall(input: TaxReserveInput): {
  needed: Money
  shortfall: Money
} {
  const open = [...input.estimates]
  const bills = [...input.taxBills].sort((a, b) => b.compare(a))
  for (const bill of bills) {
    const index = nearestIndex(open, bill)
    if (index >= 0) {
      open.splice(index, 1)
    }
  }
  const estimated = open.flatMap(estimate =>
    estimate.amount ? [estimate.amount] : [],
  )
  const needed = total([...bills, ...estimated, ...input.otherBills])
  const gap = needed.subtract(input.balance)
  return { needed, shortfall: gap.isPositive() ? gap : Money.zero() }
}
