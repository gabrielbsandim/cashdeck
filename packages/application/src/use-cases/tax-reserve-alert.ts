import {
  type Bill,
  type BillStatus,
  dasDueDate,
  type LocalDate,
  taxReserveShortfall,
} from '@cashdeck/domain'
import { formatDay, formatMoney } from '@/use-cases/alert-events'
import { type AutoDebitCheck } from '@/use-cases/auto-debit'
import { type Deps } from '@/use-cases/deps'
import { addMonths, firstDay, monthOf } from '@/use-cases/shared'
import {
  entityBills,
  GUIDE_STATUSES,
  monthGuides,
  taxEstimates,
} from '@/use-cases/tax-guides'

export type TaxReserveDeps = Pick<
  Deps,
  'entities' | 'accounts' | 'documents' | 'invoices' | 'alerts' | 'bills'
>

const FUNDED: readonly BillStatus[] = ['OPEN', 'NEEDS_CONFIRMATION']

const formatCompetence = (competence: string) => {
  const [year, month] = competence.split('-')
  return `${month}/${year}`
}

const latest = (days: readonly LocalDate[], floor: LocalDate) =>
  days.reduce((last, day) => (day > last ? day : last), floor)

export function makeTaxReserveAlert(deps: TaxReserveDeps) {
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
    // An auto-debit guide is the bank's to pay, as LOW_BALANCE treats it.
    const guides = monthGuides(
      await entityBills(deps, tenantId, entity.id, GUIDE_STATUSES),
      month,
      isAutoDebit,
    )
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
    const { estimates: list, revenueKnown } = await taxEstimates(
      deps,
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
