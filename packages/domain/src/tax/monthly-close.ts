import { Money } from '@/money/money'
import { proLaboreInss } from '@/tax/inss'
import { proLaboreIrrf } from '@/tax/irrf'

export type MonthlyCloseInput = {
  cash: Money
  reserve: Money
  pending: Money
  proLaboreGross: Money | null
  revenueKnown: boolean
  recorded: { proLabore: Money; distribution: Money }
}

export type CloseStep = { amount: Money; recorded: Money; left: Money }

// A null distribution is a month whose DAS cannot be estimated, so the cash
// the taxes still need is unknown.
export type MonthlyClosePlan = {
  proLabore: CloseStep
  distribution: { amount: Money | null; recorded: Money; left: Money | null }
}

const atLeastZero = (value: Money) =>
  value.isNegative() ? Money.zero(value.currency) : value

function netProLabore(gross: Money | null): Money {
  if (!gross) {
    return Money.zero()
  }
  const inss = proLaboreInss(gross)
  const net = gross.subtract(inss).subtract(proLaboreIrrf(gross, inss))
  // Payroll pays a whole real and carries the cents as change to next month.
  return Money.of(Math.ceil(net.cents / 100) * 100, net.currency)
}

// The taxes stay in the company, the pro-labore goes first so it can be traced
// on its own, and what cash has left after both is the profit to distribute.
export function planMonthlyClose(input: MonthlyCloseInput): MonthlyClosePlan {
  const amount = netProLabore(input.proLaboreGross)
  const proLabore = {
    amount,
    recorded: input.recorded.proLabore,
    left: atLeastZero(amount.subtract(input.recorded.proLabore)),
  }
  const recorded = input.recorded.distribution
  if (!input.revenueKnown) {
    return { proLabore, distribution: { amount: null, recorded, left: null } }
  }
  const left = atLeastZero(
    input.cash
      .subtract(input.reserve)
      .subtract(input.pending)
      .subtract(proLabore.left),
  )
  return {
    proLabore,
    distribution: { amount: recorded.add(left), recorded, left },
  }
}
