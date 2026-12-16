import {
  type Bill,
  type BillKind,
  type BillStatus,
  dasDueDate,
  type LocalDate,
  type Money,
  type TaxEstimate,
  taxReserveShortfall,
} from '@cashdeck/domain'
import { formatDay, formatMoney } from '@/use-cases/alert-events'
import { type Deps } from '@/use-cases/deps'
import { proLaboreGuide } from '@/use-cases/payroll'
import { dasFor } from '@/use-cases/revenue'
import { addMonths, allPages, firstDay, monthOf } from '@/use-cases/shared'

export type TaxReserveDeps = Pick<
  Deps,
  'entities' | 'accounts' | 'documents' | 'invoices' | 'alerts' | 'bills'
>

// A guide is registered for the 20th even when it is paid on the business day
// before, so bills are taken up to the 20th while the alert stops at that day.
const GUIDE_DAY = 20

const TAX_GUIDES: readonly BillKind[] = ['TAX_BARCODE', 'DARF_NO_BARCODE']
const FUNDED: readonly BillStatus[] = ['OPEN', 'NEEDS_CONFIRMATION']
// Paid, or being paid from outside the reserve.
const SETTLING: readonly BillStatus[] = [
  'PAID',
  'PROCESSING',
  'AWAITING_BANK_APPROVAL',
  'ASSISTED',
]

const isGuide = (bill: Bill) => TAX_GUIDES.includes(bill.kind)

const inMonth = (bill: Bill, month: string) =>
  bill.dueDate >= firstDay(month) && bill.dueDate <= `${month}-${GUIDE_DAY}`

const formatCompetence = (competence: string) => {
  const [year, month] = competence.split('-')
  return `${month}/${year}`
}

export function makeTaxReserveAlert(deps: TaxReserveDeps) {
  async function estimates(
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
      list.push({ guide: 'INSS', amount: inss })
    }
    return { estimates: list, revenueKnown: das.known }
  }

  async function settledGuides(
    tenantId: string,
    entityId: string,
    month: string,
  ): Promise<Money[]> {
    const pages = await Promise.all(
      SETTLING.map(status =>
        allPages(request =>
          deps.bills.list(tenantId, { entityId, status }, request),
        ),
      ),
    )
    return pages
      .flat()
      .filter(bill => isGuide(bill) && inMonth(bill, month))
      .map(bill => bill.amount)
  }

  // `bills` are every unpaid bill of the tenant the bank does not debit itself.
  return async function taxReserveAlert(
    tenantId: string,
    day: LocalDate,
    bills: readonly Bill[],
  ): Promise<boolean> {
    const month = monthOf(day)
    const competence = addMonths(month, -1)
    const due = dasDueDate(competence)
    if (day > due) {
      return false
    }
    const entity = await deps.entities.findByKind(tenantId, 'PJ')
    if (!entity) {
      return false
    }
    const accounts = await deps.accounts.listByEntity(tenantId, entity.id)
    const reserve = accounts.find(account => account.isReserve)
    if (!reserve) {
      return false
    }
    const own = bills.filter(
      bill =>
        bill.entityId === entity.id &&
        FUNDED.includes(bill.status) &&
        inMonth(bill, month),
    )
    const [{ estimates: list, revenueKnown }, paidTaxBills] = await Promise.all(
      [
        estimates(tenantId, entity.id, competence),
        settledGuides(tenantId, entity.id, month),
      ],
    )
    const { needed, shortfall, unknownLeft } = taxReserveShortfall({
      balance: reserve.balance,
      estimates: list,
      taxBills: own.filter(isGuide).map(bill => bill.amount),
      paidTaxBills,
      otherBills: own.filter(bill => !isGuide(bill)).map(bill => bill.amount),
    })
    // Missing revenue alone raises the alert only while no guide stands for
    // the DAS; with one, the alert still says the revenue is missing.
    if (shortfall.isZero() && !unknownLeft) {
      return false
    }
    const emitted = await deps.alerts.emit({
      tenantId,
      type: 'TAX_RESERVE_SHORT',
      entityId: entity.id,
      data: {
        neededCents: String(needed.cents),
        balanceCents: String(reserve.balance.cents),
        shortfallCents: String(shortfall.cents),
        needed: formatMoney(needed),
        balance: formatMoney(reserve.balance),
        shortfall: formatMoney(shortfall),
        competence,
        month: formatCompetence(competence),
        due,
        dueDate: formatDay(due),
        ...(revenueKnown ? {} : { revenueMissing: competence }),
      },
      dedupeKey: `TAX_RESERVE_SHORT:${entity.id}:${competence}:${day}`,
    })
    return emitted !== null
  }
}
