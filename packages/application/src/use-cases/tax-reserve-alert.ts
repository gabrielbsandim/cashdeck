import {
  type Bill,
  type BillStatus,
  dasDueDate,
  type LocalDate,
  type RegisteredGuide,
  type TaxEstimate,
  taxGuideOf,
  taxReserveShortfall,
} from '@cashdeck/domain'
import { formatDay, formatMoney } from '@/use-cases/alert-events'
import { type AutoDebitCheck } from '@/use-cases/auto-debit'
import { type Deps } from '@/use-cases/deps'
import { proLaboreGuide } from '@/use-cases/payroll'
import { dasFor } from '@/use-cases/revenue'
import { addMonths, allPages, firstDay, monthOf } from '@/use-cases/shared'

export type TaxReserveDeps = Pick<
  Deps,
  'entities' | 'accounts' | 'documents' | 'invoices' | 'alerts' | 'bills'
>

const FUNDED: readonly BillStatus[] = ['OPEN', 'NEEDS_CONFIRMATION']
// Until the bank debits it, a guide still draws on the reserve.
const DRAWING: readonly BillStatus[] = [
  ...FUNDED,
  'PROCESSING',
  'AWAITING_BANK_APPROVAL',
  'ASSISTED',
]
const GUIDE_STATUSES: readonly BillStatus[] = [...DRAWING, 'PAID']

const formatCompetence = (competence: string) => {
  const [year, month] = competence.split('-')
  return `${month}/${year}`
}

const latest = (days: readonly LocalDate[], floor: LocalDate) =>
  days.reduce((last, day) => (day > last ? day : last), floor)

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
      list.push({ guide: 'DARF', amount: inss })
    }
    return { estimates: list, revenueKnown: das.known }
  }

  // The guides of last month's competence fall due this month, whichever day
  // a holiday or a weekend moves them to.
  async function monthGuides(
    tenantId: string,
    entityId: string,
    month: string,
    isAutoDebit: AutoDebitCheck,
  ): Promise<{ bill: Bill; guide: RegisteredGuide }[]> {
    const pages = await Promise.all(
      GUIDE_STATUSES.map(status =>
        allPages(request =>
          deps.bills.list(tenantId, { entityId, status }, request),
        ),
      ),
    )
    return pages.flat().flatMap(bill => {
      const kind = taxGuideOf(bill.kind, bill.code)
      if (!kind || monthOf(bill.dueDate) !== month) {
        return []
      }
      // An auto-debit guide is the bank's to pay, as LOW_BALANCE treats it.
      const paid = !DRAWING.includes(bill.status) || isAutoDebit(bill)
      return [{ bill, guide: { guide: kind, amount: bill.amount, paid } }]
    })
  }

  // `bills` are every unpaid bill of the tenant the bank does not debit itself.
  return async function taxReserveAlert(
    tenantId: string,
    day: LocalDate,
    bills: readonly Bill[],
    isAutoDebit: AutoDebitCheck,
  ): Promise<boolean> {
    const month = monthOf(day)
    const competence = addMonths(month, -1)
    const entity = await deps.entities.findByKind(tenantId, 'PJ')
    if (!entity) {
      return false
    }
    const guides = await monthGuides(tenantId, entity.id, month, isAutoDebit)
    const due = latest(
      guides.filter(item => !item.guide.paid).map(item => item.bill.dueDate),
      dasDueDate(competence),
    )
    if (day > due) {
      return false
    }
    const accounts = await deps.accounts.listByEntity(tenantId, entity.id)
    const reserve = accounts.find(account => account.isReserve)
    if (!reserve) {
      return false
    }
    const guideIds = new Set(guides.map(item => item.bill.id))
    const otherBills = bills
      .filter(
        bill =>
          bill.entityId === entity.id &&
          FUNDED.includes(bill.status) &&
          !guideIds.has(bill.id) &&
          bill.dueDate >= firstDay(month) &&
          bill.dueDate <= due,
      )
      .map(bill => bill.amount)
    const { estimates: list, revenueKnown } = await estimates(
      tenantId,
      entity.id,
      competence,
    )
    const { needed, shortfall, unknownLeft } = taxReserveShortfall({
      balance: reserve.balance,
      estimates: list,
      guides: guides.map(item => item.guide),
      otherBills,
    })
    // Missing revenue alone raises the alert only while no DAS is registered;
    // with one, the alert still says the revenue is missing.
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
