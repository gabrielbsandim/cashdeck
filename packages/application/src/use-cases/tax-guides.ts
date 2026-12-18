import {
  type Bill,
  type BillStatus,
  type RegisteredGuide,
  type TaxEstimate,
  taxGuideOf,
} from '@cashdeck/domain'
import { type AutoDebitCheck } from '@/use-cases/auto-debit'
import { type Deps } from '@/use-cases/deps'
import { proLaboreGuide } from '@/use-cases/payroll'
import { dasFor } from '@/use-cases/revenue'
import { allPages, monthOf } from '@/use-cases/shared'

// Until the bank debits it, a bill still draws on the company cash.
export const DRAWING: readonly BillStatus[] = [
  'OPEN',
  'NEEDS_CONFIRMATION',
  'PROCESSING',
  'AWAITING_BANK_APPROVAL',
  'ASSISTED',
]

export const GUIDE_STATUSES: readonly BillStatus[] = [...DRAWING, 'PAID']

export type MonthGuide = { bill: Bill; guide: RegisteredGuide }

export async function taxEstimates(
  deps: Pick<Deps, 'invoices' | 'documents'>,
  tenantId: string,
  entityId: string,
  competence: string,
): Promise<{ estimates: TaxEstimate[]; revenueKnown: boolean }> {
  const [das, inss] = await Promise.all([
    dasFor(deps, tenantId, entityId, competence),
    proLaboreGuide(deps, tenantId, competence),
  ])
  const list: TaxEstimate[] = [
    { guide: 'DAS', amount: das.known ? das.amount : null },
  ]
  if (inss) {
    list.push({ guide: 'DARF', amount: inss })
  }
  return { estimates: list, revenueKnown: das.known }
}

export async function entityBills(
  deps: Pick<Deps, 'bills'>,
  tenantId: string,
  entityId: string,
  statuses: readonly BillStatus[],
): Promise<Bill[]> {
  const pages = await Promise.all(
    statuses.map(status =>
      allPages(request =>
        deps.bills.list(tenantId, { entityId, status }, request),
      ),
    ),
  )
  return pages.flat()
}

// The guides of last month's competence fall due this month, whichever day
// a holiday or a weekend moves them to.
export function monthGuides(
  bills: readonly Bill[],
  month: string,
  isAutoDebit: AutoDebitCheck,
): MonthGuide[] {
  return bills.flatMap(bill => {
    const kind = taxGuideOf(bill.kind, bill.code)
    if (!kind || monthOf(bill.dueDate) !== month) {
      return []
    }
    const paid = !DRAWING.includes(bill.status) || isAutoDebit(bill)
    return [{ bill, guide: { guide: kind, amount: bill.amount, paid } }]
  })
}
