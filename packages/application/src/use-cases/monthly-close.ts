import {
  CASH_ACCOUNT_TYPES,
  Money,
  planMonthlyClose,
  taxReserveShortfall,
} from '@cashdeck/domain'
import { money } from '@/dtos/common'
import { type MonthlyCloseView } from '@/dtos/monthly-close'
import { type TransferKind } from '@/ports/records'
import { type Deps } from '@/use-cases/deps'
import { payrollWindow, sum } from '@/use-cases/payroll'
import {
  addMonths,
  lastDay,
  monthInstants,
  monthOf,
  requireEntity,
  today,
} from '@/use-cases/shared'
import {
  DRAWING,
  entityBills,
  GUIDE_STATUSES,
  monthGuides,
  taxEstimates,
} from '@/use-cases/tax-guides'

export type MonthlyCloseDeps = Pick<
  Deps,
  | 'entities'
  | 'accounts'
  | 'documents'
  | 'invoices'
  | 'bills'
  | 'transfers'
  | 'clock'
>

const neverAutoDebit = () => false

// Closing competence M: its guides and the transfers it funds land in M+1, and
// cash is today's balance, so what was already sent has already left it.
export function makeMonthlyClose(deps: MonthlyCloseDeps) {
  async function proLaboreGross(tenantId: string, competence: string) {
    const entry = (await payrollWindow(deps, tenantId, competence)).find(
      candidate => candidate.proLaboreCents > 0,
    )
    return entry ? Money.of(entry.proLaboreCents) : null
  }

  async function sentIn(tenantId: string, month: string) {
    const transfers = await deps.transfers.list(tenantId, monthInstants(month))
    const of = (kind: TransferKind) =>
      sum(transfers.filter(t => t.kind === kind).map(t => t.amount))
    return {
      proLabore: of('PRO_LABORE'),
      distribution: of('PROFIT_DISTRIBUTION'),
    }
  }

  return async function monthlyClose(
    tenantId: string,
    month?: string,
  ): Promise<MonthlyCloseView> {
    const competence = month ?? addMonths(monthOf(today(deps.clock.now())), -1)
    const next = addMonths(competence, 1)
    const entity = await requireEntity(deps.entities, tenantId, 'PJ')
    const [accounts, bills, taxes, gross, recorded] = await Promise.all([
      deps.accounts.listByEntity(tenantId, entity.id),
      entityBills(deps, tenantId, entity.id, GUIDE_STATUSES),
      taxEstimates(deps, tenantId, entity.id, competence),
      proLaboreGross(tenantId, competence),
      sentIn(tenantId, next),
    ])
    const cash = sum(
      accounts
        .filter(
          account =>
            CASH_ACCOUNT_TYPES.includes(account.type) &&
            account.balance.currency === 'BRL',
        )
        .map(account => account.balance),
    )
    const guides = monthGuides(bills, next, neverAutoDebit)
    const guideIds = new Set(guides.map(item => item.bill.id))
    const { needed: reserve, unknownLeft } = taxReserveShortfall({
      balance: Money.zero(),
      estimates: taxes.estimates,
      guides: guides.map(item => item.guide),
      otherBills: [],
    })
    const pending = sum(
      bills
        .filter(
          bill =>
            DRAWING.includes(bill.status) &&
            !guideIds.has(bill.id) &&
            bill.dueDate <= lastDay(next),
        )
        .map(bill => bill.amount),
    )
    const plan = planMonthlyClose({
      cash,
      reserve,
      pending,
      proLaboreGross: gross,
      revenueKnown: !unknownLeft,
      recorded,
    })
    const orNull = (value: Money | null) => (value ? money(value) : null)
    return {
      competence,
      cash: money(cash),
      reserve: money(reserve),
      pending: money(pending),
      revenueMissing: unknownLeft,
      steps: [
        {
          order: 1,
          kind: 'PRO_LABORE',
          amount: money(plan.proLabore.amount),
          recorded: money(plan.proLabore.recorded),
          left: money(plan.proLabore.left),
        },
        {
          order: 2,
          kind: 'PROFIT_DISTRIBUTION',
          amount: orNull(plan.distribution.amount),
          recorded: money(plan.distribution.recorded),
          left: orNull(plan.distribution.left),
        },
      ],
    }
  }
}
