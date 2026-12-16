import {
  addBusinessDays,
  addDays,
  type Bill,
  type BillStatus,
  type LocalDate,
  Money,
  toLocalDate,
} from '@cashdeck/domain'
import { billAlert, formatDay, formatMoney } from '@/use-cases/alert-events'
import { loadAutoDebit } from '@/use-cases/auto-debit'
import { makeRunBudgetAlerts } from '@/use-cases/budget-alerts'
import { type Deps } from '@/use-cases/deps'
import { allPages, firstDay, monthOf } from '@/use-cases/shared'
import { makeTaxReserveAlert } from '@/use-cases/tax-reserve-alert'
import {
  makeWatchAlerts,
  type WatchAlertDeps,
  type WatchAlertsResult,
} from '@/use-cases/watch-alerts'

type DailyAlertDeps = Pick<
  Deps,
  | 'bills'
  | 'accounts'
  | 'clock'
  | 'alerts'
  | 'documents'
  | 'funder'
  | 'entities'
  | 'transactions'
  | 'categories'
  | 'budgets'
  | 'audit'
  | 'ids'
  | 'invoices'
> &
  WatchAlertDeps

export type DailyAlertsResult = {
  dueSoon: number
  lowBalance: number
  taxReserve: number
  budgets: number
} & WatchAlertsResult

const UNPAID: readonly BillStatus[] = [
  'OPEN',
  'NEEDS_CONFIRMATION',
  'AWAITING_BANK_APPROVAL',
  'ASSISTED',
]

// The ones the reserve funds on the due date; assisted and bank-approved
// bills are paid from elsewhere.
const FUNDED: readonly BillStatus[] = ['OPEN', 'NEEDS_CONFIRMATION']

// Wide enough for tomorrow's ladder run and for this month's tax guides.
const MONTH_DAYS = 31

export function makeRunDailyAlerts(deps: DailyAlertDeps) {
  const runWatchAlerts = makeWatchAlerts(deps)
  const runBudgetAlerts = makeRunBudgetAlerts(deps)
  const taxReserveAlert = makeTaxReserveAlert(deps)

  async function dueBetween(
    tenantId: string,
    from: LocalDate,
    to: LocalDate,
  ): Promise<Bill[]> {
    const bills: Bill[] = []
    for (const status of UNPAID) {
      const page = await allPages(request =>
        deps.bills.list(tenantId, { status }, request),
      )
      bills.push(
        ...page.filter(bill => bill.dueDate >= from && bill.dueDate <= to),
      )
    }
    return bills
  }

  // Without a reserve account the bills are paid from the Asaas balance, which
  // has to be topped up by hand while payouts stays unauthorized.
  async function reserveBalance(
    tenantId: string,
    entityId: string,
  ): Promise<Money | null> {
    const accounts = await deps.accounts.listByEntity(tenantId, entityId)
    const reserve = accounts.find(account => account.isReserve)
    if (reserve) {
      return reserve.balance
    }
    const entity = await deps.entities.findById(tenantId, entityId)
    if (entity?.kind !== 'PF') {
      return null
    }
    try {
      const cents = await deps.funder.availableCents({ tenantId, entityId })
      return Money.of(cents)
    } catch {
      return null
    }
  }

  async function lowBalance(
    tenantId: string,
    entityId: string,
    bills: Bill[],
    day: LocalDate,
  ): Promise<boolean> {
    const lastDue = bills.reduce(
      (last, bill) => (bill.dueDate > last ? bill.dueDate : last),
      day,
    )
    const balance = await reserveBalance(tenantId, entityId)
    if (!balance) {
      return false
    }
    const needed = bills.reduce(
      (sum, bill) => sum.add(bill.amount),
      Money.zero(),
    )
    const shortfall = needed.subtract(balance)
    if (!shortfall.isPositive()) {
      return false
    }
    const emitted = await deps.alerts.emit({
      tenantId,
      type: 'LOW_BALANCE',
      entityId,
      data: {
        shortfall: formatMoney(shortfall),
        balance: formatMoney(balance),
        needed: formatMoney(needed),
        dueDate: formatDay(lastDue),
      },
      dedupeKey: `LOW_BALANCE:${entityId}:${day}`,
    })
    return emitted !== null
  }

  return async function runDailyAlerts(
    tenantId: string,
  ): Promise<DailyAlertsResult> {
    const day = toLocalDate(deps.clock.now())
    const tomorrow = addDays(day, 1)
    // Tomorrow's ladder pays up to one business day after it: checking now
    // leaves a day to top up, two or more before the due date.
    const horizon = addBusinessDays(tomorrow, 1)
    const isAutoDebit = await loadAutoDebit(deps, tenantId)
    // The bank debits these by itself: nothing to pay and nothing to fund.
    const unpaid = (
      await dueBetween(
        tenantId,
        firstDay(monthOf(day)),
        addDays(day, MONTH_DAYS),
      )
    ).filter(bill => !isAutoDebit(bill))
    const bills = unpaid.filter(
      bill => bill.dueDate >= tomorrow && bill.dueDate <= horizon,
    )
    const result = { dueSoon: 0, lowBalance: 0 }
    for (const bill of bills.filter(item => item.dueDate === tomorrow)) {
      const alert = billAlert(
        'BILL_DUE_SOON',
        bill,
        {},
        `BILL_DUE_SOON:${bill.id}:${bill.dueDate}`,
      )
      result.dueSoon += (await deps.alerts.emit(alert)) ? 1 : 0
    }
    const funded = bills.filter(bill => FUNDED.includes(bill.status))
    const entities = new Set(funded.map(bill => bill.entityId))
    for (const entityId of entities) {
      const own = funded.filter(bill => bill.entityId === entityId)
      result.lowBalance += (await lowBalance(tenantId, entityId, own, day))
        ? 1
        : 0
    }
    const taxReserve = (await taxReserveAlert(
      tenantId,
      day,
      unpaid,
      isAutoDebit,
    ))
      ? 1
      : 0
    const budgets = await runBudgetAlerts(tenantId)
    return {
      ...result,
      taxReserve,
      budgets,
      ...(await runWatchAlerts(tenantId)),
    }
  }
}
