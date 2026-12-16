import {
  type Bill,
  type BillKind,
  type BillStatus,
  type LocalDate,
  type TaxEstimate,
  taxReserveShortfall,
} from '@cashdeck/domain'
import { formatDay, formatMoney } from '@/use-cases/alert-events'
import { type Deps } from '@/use-cases/deps'
import { proLaboreGuide } from '@/use-cases/payroll'
import { dasFor } from '@/use-cases/revenue'
import { addMonths, firstDay, monthOf } from '@/use-cases/shared'

export type TaxReserveDeps = Pick<
  Deps,
  'entities' | 'accounts' | 'documents' | 'invoices' | 'alerts'
>

// The guides are due on the 20th; checking against it, not the business day
// the DAS moves back to, keeps a guide registered for the 20th in the window.
const GUIDE_DAY = 20

const TAX_GUIDES: readonly BillKind[] = ['TAX_BARCODE', 'DARF_NO_BARCODE']
const FUNDED: readonly BillStatus[] = ['OPEN', 'NEEDS_CONFIRMATION']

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

  // `bills` are every unpaid bill of the tenant the bank does not debit itself.
  return async function taxReserveAlert(
    tenantId: string,
    day: LocalDate,
    bills: readonly Bill[],
  ): Promise<boolean> {
    const month = monthOf(day)
    const due = `${month}-${GUIDE_DAY}`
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
    const competence = addMonths(month, -1)
    const own = bills.filter(
      bill =>
        bill.entityId === entity.id &&
        FUNDED.includes(bill.status) &&
        bill.dueDate >= firstDay(month) &&
        bill.dueDate <= due,
    )
    const isGuide = (bill: Bill) => TAX_GUIDES.includes(bill.kind)
    const taxBills = own.filter(isGuide).map(bill => bill.amount)
    const { estimates: list, revenueKnown } = await estimates(
      tenantId,
      entity.id,
      competence,
    )
    const { needed, shortfall } = taxReserveShortfall({
      balance: reserve.balance,
      estimates: list,
      taxBills,
      otherBills: own.filter(bill => !isGuide(bill)).map(bill => bill.amount),
    })
    // The largest registered guide stands for an unknown DAS, so revenue is
    // only worth asking for while no guide is registered.
    const asksForRevenue = !revenueKnown && taxBills.length === 0
    if (shortfall.isZero() && !asksForRevenue) {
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
