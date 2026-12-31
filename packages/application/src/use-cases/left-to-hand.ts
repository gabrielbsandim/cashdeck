import {
  type Bill,
  type FinancialEntity,
  hasCommittedAttempt,
  inFlightAttempt,
  isAtAssistedStep,
} from '@cashdeck/domain'
import { loadAutoDebit } from '@/use-cases/auto-debit'
import { paymentSteps } from '@/use-cases/build-payment-plan'
import { type Deps } from '@/use-cases/deps'
import { READY } from '@/use-cases/run-payment-ladder'

export type LeftToHandDeps = Pick<
  Deps,
  'settings' | 'rails' | 'payments' | 'documents'
>

// Whether confirming the bill now leaves it for the user to pay by hand. It
// follows the order of the ladder: a wrong yes makes the user pay twice.
export function makeLeftToHand(deps: LeftToHandDeps) {
  return async function leftToHand(
    tenantId: string,
    owner: FinancialEntity,
    bill: Bill,
  ): Promise<boolean> {
    const attempts = await deps.payments.listAttempts(tenantId, bill.id)
    if (hasCommittedAttempt(attempts) || inFlightAttempt(attempts)) {
      return false
    }
    const isAutoDebit = await loadAutoDebit(deps, tenantId)
    if (isAutoDebit(bill)) {
      return false
    }
    if (!READY.includes(bill.status)) {
      return bill.status === 'ASSISTED'
    }
    const { killSwitch } = await deps.settings.get(tenantId, owner.id)
    if (killSwitch) {
      return true
    }
    const plan = await deps.payments.findPlan(tenantId, bill.id)
    if (plan) {
      return isAtAssistedStep(plan)
    }
    const steps = await paymentSteps(deps, tenantId, owner, bill)
    return steps.every(step => step.mode === 'ASSISTED')
  }
}
