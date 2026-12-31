import { describe, expect, it } from 'vitest'
import { type Bill, Money } from '@cashdeck/domain'
import { account, bill, fullDeps, invoice } from '@/testing/deps.test-helpers'
import { TENANT } from '@/testing/scenario.test-helpers'
import { ALERT_TEXTS, ALERT_TEXTS_EN } from '@/use-cases/alert-events'
import { makeSetAutoDebit } from '@/use-cases/auto-debit'
import { makeGetBill } from '@/use-cases/bills'
import { makeRunDailyAlerts } from '@/use-cases/daily-alerts'
import { makePayroll } from '@/use-cases/payroll'
import { makeRevenue } from '@/use-cases/revenue'
import { makeTaxReserveAlert } from '@/use-cases/tax-reserve-alert'

// December 2026: the competence is 2026-11. Its registered DAS falls on
// Monday the 21st; with none, the window ends on Friday the 18th.
const DAY = '2026-12-10'
const GUIDE_DUE = '2026-12-21'
const DUE = '2026-12-18'
const DAS_CODE = `858600000118250${'0328'}${'0'.repeat(25)}`
const DARF_CODE = `858100000104002${'0385'}${'0'.repeat(25)}`
const OTHER_GUIDE_CODE = `858000000025000${'0179'}${'0'.repeat(25)}`
const COMPETENCE = '2026-11'
const INSS = 55_000
const DAS_BILL = 118_250
const DAS_ESTIMATE = 120_000

type Options = {
  day?: string
  balance?: number | null
  revenue?: 'none' | 'entry' | 'invoice' | 'cancelled'
  payroll?: boolean
}

async function setup(options: Options = {}) {
  const deps = fullDeps()
  deps.clock.set(new Date(`${options.day ?? DAY}T12:00:00Z`))
  if (options.balance !== null) {
    await deps.accounts.save(
      account({
        id: 'pj-reserve',
        entityId: 'pj',
        isReserve: true,
        balance: Money.of(options.balance ?? 0),
      }),
    )
  }
  if (options.payroll !== false) {
    await makePayroll(deps).save(TENANT, COMPETENCE, {
      proLaboreCents: 500_000,
      salariesCents: 0,
      fgtsCents: 0,
    })
  }
  await makePayroll(deps).declare(TENANT, { annex: 'III' })
  const revenue = options.revenue ?? 'none'
  if (revenue === 'entry') {
    await makeRevenue(deps).save(TENANT, COMPETENCE, {
      domesticCents: 2_000_000,
      exportCents: 0,
    })
  }
  if (revenue === 'invoice' || revenue === 'cancelled') {
    await deps.invoices.save(
      invoice({
        id: 'sale',
        competence: COMPETENCE,
        amount: Money.of(2_000_000),
        status: revenue === 'invoice' ? 'ISSUED' : 'CANCELLED',
      }),
    )
  }
  return deps
}

const dasBill = (overrides: Partial<Bill> = {}) =>
  bill({
    id: 'das',
    entityId: 'pj',
    kind: 'TAX_BARCODE',
    code: DAS_CODE,
    status: 'OPEN',
    amount: Money.of(DAS_BILL),
    dueDate: GUIDE_DUE,
    ...overrides,
  })

const taxAlerts = (deps: Awaited<ReturnType<typeof setup>>) =>
  deps.alerts.emitted.filter(alert => alert.type === 'TAX_RESERVE_SHORT')

describe('tax reserve alert', () => {
  it('criterion 1: a DAS bill plus the INSS estimate is the need when revenue is missing', async () => {
    const deps = await setup({ balance: 100_000 })
    await deps.bills.save(dasBill())

    const result = await makeRunDailyAlerts(deps)(TENANT)

    expect(result.taxReserve).toBe(1)
    expect(taxAlerts(deps)).toHaveLength(1)
    expect(taxAlerts(deps)[0]).toMatchObject({
      tenantId: TENANT,
      entityId: 'pj',
      data: {
        neededCents: String(DAS_BILL + INSS),
        balanceCents: '100000',
        shortfallCents: String(DAS_BILL + INSS - 100_000),
        competence: COMPETENCE,
        due: GUIDE_DUE,
        revenueMissing: COMPETENCE,
      },
    })
  })

  it('criterion 2: a DAS bill and the DAS estimate are never summed together', async () => {
    const deps = await setup({ balance: 0, revenue: 'entry' })
    await deps.bills.save(dasBill())

    await makeRunDailyAlerts(deps)(TENANT)

    const [alert] = taxAlerts(deps)
    expect(alert?.data.neededCents).toBe(String(DAS_BILL + INSS))
    expect(alert?.data.neededCents).not.toBe(
      String(DAS_BILL + DAS_ESTIMATE + INSS),
    )
    expect(alert?.data.revenueMissing ?? '').toBe('')
  })

  it('criterion 2: without a DAS bill the known revenue sets the DAS estimate', async () => {
    const deps = await setup({ balance: 0, revenue: 'entry' })

    await makeRunDailyAlerts(deps)(TENANT)

    expect(taxAlerts(deps)[0]?.data.neededCents).toBe(
      String(DAS_ESTIMATE + INSS),
    )
  })

  it('criterion 3: no alert when the balance covers the need and revenue is known', async () => {
    const deps = await setup({ balance: DAS_BILL + INSS, revenue: 'entry' })
    await deps.bills.save(dasBill())

    const result = await makeRunDailyAlerts(deps)(TENANT)

    expect(result.taxReserve).toBe(0)
    expect(taxAlerts(deps)).toHaveLength(0)
  })

  it('criterion 3 boundary: one cent short raises the alert with a one cent shortfall', async () => {
    const deps = await setup({ balance: DAS_BILL + INSS - 1, revenue: 'entry' })
    await deps.bills.save(dasBill())

    const result = await makeRunDailyAlerts(deps)(TENANT)

    expect(result.taxReserve).toBe(1)
    expect(taxAlerts(deps)[0]?.data.shortfallCents).toBe('1')
  })

  it('counts the other open company bills due up to the guides themselves', async () => {
    const deps = await setup({ balance: 0, revenue: 'entry' })
    await deps.bills.save(dasBill())
    await deps.bills.save(
      bill({
        id: 'rent',
        entityId: 'pj',
        dueDate: '2026-12-15',
        amount: Money.of(20_000),
      }),
    )
    await deps.bills.save(
      bill({
        id: 'with-the-guide',
        entityId: 'pj',
        dueDate: GUIDE_DUE,
        amount: Money.of(3_000),
      }),
    )
    await deps.bills.save(
      bill({
        id: 'after',
        entityId: 'pj',
        dueDate: '2026-12-22',
        amount: Money.of(9_000),
      }),
    )
    await deps.bills.save(
      bill({
        id: 'paid',
        entityId: 'pj',
        status: 'PAID',
        dueDate: '2026-12-15',
        amount: Money.of(7_000),
      }),
    )
    await deps.bills.save(
      bill({
        id: 'personal',
        entityId: 'pf',
        dueDate: '2026-12-15',
        amount: Money.of(5_000),
      }),
    )

    await makeRunDailyAlerts(deps)(TENANT)

    expect(taxAlerts(deps)[0]?.data.neededCents).toBe(
      String(DAS_BILL + INSS + 20_000 + 3_000),
    )
  })

  it('criterion 4: raises the alert from the 1st to the day the guides are due', async () => {
    for (const day of ['2026-12-01', DUE]) {
      const deps = await setup({ day, balance: 0, revenue: 'entry' })
      const result = await makeRunDailyAlerts(deps)(TENANT)
      expect([day, result.taxReserve]).toEqual([day, 1])
    }
  })

  it('criterion 4: stays quiet once the guides are due, and before the 1st', async () => {
    for (const day of [
      '2026-12-19',
      '2026-12-20',
      '2026-12-31',
      '2026-11-30',
    ]) {
      const deps = await setup({ day, balance: 0, revenue: 'entry' })
      const result = await makeRunDailyAlerts(deps)(TENANT)
      expect([day, result.taxReserve]).toEqual([day, 0])
      expect(taxAlerts(deps)).toHaveLength(0)
    }
  })

  it('criterion 4: runs to the day a registered guide falls due, not a paid one', async () => {
    const until = await setup({ day: GUIDE_DUE, balance: 0, revenue: 'entry' })
    await until.bills.save(dasBill())
    const after = await setup({
      day: '2026-12-22',
      balance: 0,
      revenue: 'entry',
    })
    await after.bills.save(dasBill())
    const paid = await setup({
      day: '2026-12-19',
      balance: 0,
      revenue: 'entry',
    })
    await paid.bills.save(dasBill({ status: 'PAID' }))

    const results = await Promise.all(
      [until, after, paid].map(deps => makeRunDailyAlerts(deps)(TENANT)),
    )

    expect(results.map(result => result.taxReserve)).toEqual([1, 0, 0])
    expect(taxAlerts(until)[0]?.data).toMatchObject({
      due: GUIDE_DUE,
      dueDate: '21/12',
    })
  })

  it('criterion 4: stays quiet without a company reserve account', async () => {
    const deps = await setup({ balance: null, revenue: 'entry' })
    await deps.accounts.save(
      account({ id: 'pj-cash', entityId: 'pj', balance: Money.of(0) }),
    )
    await deps.bills.save(dasBill())

    const result = await makeRunDailyAlerts(deps)(TENANT)

    expect(result.taxReserve).toBe(0)
    expect(taxAlerts(deps)).toHaveLength(0)
  })

  it('criterion 4: stays quiet for a tenant with no company', async () => {
    const deps = await setup({ balance: 0, revenue: 'entry' })

    const raised = await makeTaxReserveAlert(deps)(
      'no-company',
      DAY,
      [],
      () => false,
    )

    expect(raised).toBe(false)
  })

  it('criterion 4: never raises it for the personal entity', async () => {
    const deps = await setup({ balance: null, revenue: 'entry' })
    await deps.accounts.save(
      account({
        id: 'pf-reserve',
        entityId: 'pf',
        isReserve: true,
        balance: Money.of(0),
      }),
    )
    await deps.bills.save(dasBill({ entityId: 'pf' }))

    const result = await makeRunDailyAlerts(deps)(TENANT)

    expect(result.taxReserve).toBe(0)
    expect(taxAlerts(deps)).toHaveLength(0)
  })

  it('criterion 5: the same day emits once, under the daily dedupe key', async () => {
    const deps = await setup({ balance: 0, revenue: 'entry' })
    const run = makeRunDailyAlerts(deps)

    const first = await run(TENANT)
    const second = await run(TENANT)

    expect([first.taxReserve, second.taxReserve]).toEqual([1, 0])
    expect(taxAlerts(deps)).toHaveLength(1)
    expect(taxAlerts(deps)[0]?.dedupeKey).toBe(
      `TAX_RESERVE_SHORT:pj:${COMPETENCE}:${DAY}`,
    )
  })

  it('criterion 5: the next day emits again', async () => {
    const deps = await setup({ balance: 0, revenue: 'entry' })
    const run = makeRunDailyAlerts(deps)
    await run(TENANT)
    deps.clock.set(new Date('2026-12-11T12:00:00Z'))

    const next = await run(TENANT)

    expect(next.taxReserve).toBe(1)
    expect(taxAlerts(deps).map(alert => alert.dedupeKey)).toEqual([
      `TAX_RESERVE_SHORT:pj:${COMPETENCE}:2026-12-10`,
      `TAX_RESERVE_SHORT:pj:${COMPETENCE}:2026-12-11`,
    ])
  })

  it('criterion 6: missing revenue and no DAS bill alerts even when the balance covers the rest', async () => {
    const deps = await setup({ balance: 10_000_000 })

    const result = await makeRunDailyAlerts(deps)(TENANT)

    expect(result.taxReserve).toBe(1)
    expect(taxAlerts(deps)[0]?.data).toMatchObject({
      neededCents: String(INSS),
      shortfallCents: '0',
      revenueMissing: COMPETENCE,
      competence: COMPETENCE,
    })
  })

  it('criterion 7: a cancelled invoice is not revenue', async () => {
    const deps = await setup({ balance: 10_000_000, revenue: 'cancelled' })

    const result = await makeRunDailyAlerts(deps)(TENANT)

    expect(result.taxReserve).toBe(1)
    expect(taxAlerts(deps)[0]?.data.revenueMissing).toBe(COMPETENCE)
    expect(taxAlerts(deps)[0]?.data.neededCents).toBe(String(INSS))
  })

  it('criterion 7: an issued invoice is revenue and sets the DAS estimate', async () => {
    const deps = await setup({ balance: 0, revenue: 'invoice' })

    await makeRunDailyAlerts(deps)(TENANT)

    const [alert] = taxAlerts(deps)
    expect(alert?.data.revenueMissing ?? '').toBe('')
    expect(alert?.data.neededCents).toBe(String(DAS_ESTIMATE + INSS))
  })

  it('criterion 8: a bill the bank debits by itself is not funded', async () => {
    const deps = await setup({ balance: DAS_BILL + INSS, revenue: 'entry' })
    await deps.bills.save(dasBill())
    await deps.bills.save(
      bill({
        id: 'debit',
        entityId: 'pj',
        dueDate: '2026-12-15',
        amount: Money.of(50_000),
      }),
    )
    await makeSetAutoDebit(deps, makeGetBill(deps))(TENANT, 'debit', true)

    const result = await makeRunDailyAlerts(deps)(TENANT)

    expect(result.taxReserve).toBe(0)
    expect(taxAlerts(deps)).toHaveLength(0)
  })

  it('criterion 8: the same bill without auto-debit does raise the alert', async () => {
    const deps = await setup({ balance: DAS_BILL + INSS, revenue: 'entry' })
    await deps.bills.save(dasBill())
    await deps.bills.save(
      bill({
        id: 'manual',
        entityId: 'pj',
        dueDate: '2026-12-15',
        amount: Money.of(50_000),
      }),
    )

    const result = await makeRunDailyAlerts(deps)(TENANT)

    expect(result.taxReserve).toBe(1)
    expect(taxAlerts(deps)[0]?.data.shortfallCents).toBe('50000')
  })

  it('criterion 8: a guide the bank debits by itself replaces its estimate and adds nothing', async () => {
    for (const day of [DAY, '2026-12-19']) {
      const deps = await setup({ day, balance: INSS, revenue: 'entry' })
      await deps.bills.save(dasBill())
      await makeSetAutoDebit(deps, makeGetBill(deps))(TENANT, 'das', true)

      const result = await makeRunDailyAlerts(deps)(TENANT)

      expect([day, result.taxReserve]).toEqual([day, 0])
    }
  })

  it('keeps the low balance alert independent of the tax reserve one', async () => {
    const deps = await setup({ balance: 0, revenue: 'entry' })
    await deps.bills.save(
      bill({
        id: 'tomorrow',
        entityId: 'pj',
        dueDate: '2026-12-11',
        amount: Money.of(8_000),
      }),
    )

    const result = await makeRunDailyAlerts(deps)(TENANT)

    expect([result.lowBalance, result.taxReserve]).toEqual([1, 1])
    expect(deps.alerts.types()).toContain('LOW_BALANCE')
    expect(deps.alerts.types()).toContain('TAX_RESERVE_SHORT')
  })

  it('lets a guide already paid cancel its estimate', async () => {
    const deps = await setup({ balance: INSS, revenue: 'entry' })
    await deps.bills.save(dasBill({ status: 'PAID' }))

    const result = await makeRunDailyAlerts(deps)(TENANT)

    expect(result.taxReserve).toBe(0)
  })

  it('ignores a paid guide of another month or of the personal entity', async () => {
    const deps = await setup({ balance: INSS, revenue: 'entry' })
    await deps.bills.save(
      dasBill({ id: 'old', status: 'PAID', dueDate: '2026-11-20' }),
    )
    await deps.bills.save(dasBill({ id: 'pf', status: 'PAID', entityId: 'pf' }))

    await makeRunDailyAlerts(deps)(TENANT)

    expect(taxAlerts(deps)[0]?.data.neededCents).toBe(
      String(DAS_ESTIMATE + INSS),
    )
  })

  it('keeps counting a guide the bank has not debited yet', async () => {
    const deps = await setup({ balance: INSS, revenue: 'entry' })
    await deps.bills.save(dasBill({ status: 'AWAITING_BANK_APPROVAL' }))

    await makeRunDailyAlerts(deps)(TENANT)

    expect(taxAlerts(deps)[0]?.data.neededCents).toBe(String(DAS_BILL + INSS))
  })

  it('estimates the DARF as INSS plus IRRF when none is registered', async () => {
    const deps = await setup({ balance: 0, revenue: 'entry' })
    await makePayroll(deps).save(TENANT, COMPETENCE, {
      proLaboreCents: 600_000,
      salariesCents: 0,
      fgtsCents: 0,
    })

    await makeRunDailyAlerts(deps)(TENANT)

    expect(taxAlerts(deps)[0]?.data.neededCents).toBe(
      String(DAS_ESTIMATE + 104_002),
    )
  })

  it('lets a DARF replace the INSS estimate and never the unknown DAS', async () => {
    const deps = await setup({ balance: 10_000_000 })
    await deps.bills.save(
      dasBill({
        id: 'darf',
        code: DARF_CODE,
        amount: Money.of(104_002),
        dueDate: DUE,
      }),
    )

    const result = await makeRunDailyAlerts(deps)(TENANT)

    expect(result.taxReserve).toBe(1)
    expect(taxAlerts(deps)[0]?.data).toMatchObject({
      neededCents: '104002',
      revenueMissing: COMPETENCE,
    })
  })

  it('keeps asking for revenue with a DARF above the INSS estimate or no payroll', async () => {
    const above = await setup({ balance: 10_000_000 })
    const noPayroll = await setup({ balance: 10_000_000, payroll: false })
    for (const deps of [above, noPayroll]) {
      await deps.bills.save(
        dasBill({
          id: 'inss',
          kind: 'DARF_NO_BARCODE',
          code: null,
          amount: Money.of(INSS + 1),
        }),
      )
    }

    const results = await Promise.all(
      [above, noPayroll].map(deps => makeRunDailyAlerts(deps)(TENANT)),
    )

    expect(results.map(result => result.taxReserve)).toEqual([1, 1])
    expect(taxAlerts(above)[0]?.data.revenueMissing).toBe(COMPETENCE)
    expect(taxAlerts(noPayroll)[0]?.data.revenueMissing).toBe(COMPETENCE)
  })

  it('treats another government guide as a bill that cancels no estimate', async () => {
    const deps = await setup({ balance: 0, revenue: 'entry' })
    const other = { kind: 'TAX_BARCODE' as const, code: OTHER_GUIDE_CODE }
    await deps.bills.save(
      bill({
        ...other,
        id: 'fee',
        entityId: 'pj',
        dueDate: '2026-12-15',
        amount: Money.of(25_000),
      }),
    )
    await deps.bills.save(
      bill({
        ...other,
        id: 'fee-paid',
        entityId: 'pj',
        status: 'PAID',
        dueDate: '2026-12-05',
        amount: Money.of(30_000),
      }),
    )

    await makeRunDailyAlerts(deps)(TENANT)

    expect(taxAlerts(deps)[0]?.data.neededCents).toBe(
      String(DAS_ESTIMATE + INSS + 25_000),
    )
  })
})

describe('tax reserve alert text', () => {
  const data = {
    shortfallCents: '50000',
    shortfall: 'R$ 500,00',
    dueDate: '18/12',
    month: '11/2026',
  }
  const missing = { ...data, revenueMissing: '2026-11' }

  it('writes the shortfall in pt-BR and English', () => {
    expect(ALERT_TEXTS.TAX_RESERVE_SHORT(data)).toEqual({
      title: 'Reserva curta para os impostos',
      body: 'Faltam R$ 500,00 na reserva da PJ para as guias e contas até 18/12.',
    })
    expect(ALERT_TEXTS_EN.TAX_RESERVE_SHORT(data).title).toBe(
      'Reserve short for taxes',
    )
  })

  it('asks for the revenue alone when nothing is short', () => {
    const quiet = { ...missing, shortfallCents: '0' }
    expect(ALERT_TEXTS.TAX_RESERVE_SHORT(quiet)).toEqual({
      title: 'Receita do mês em falta',
      body: 'Lance a receita de 11/2026 para estimar o DAS.',
    })
    expect(ALERT_TEXTS_EN.TAX_RESERVE_SHORT(quiet)).toEqual({
      title: 'Monthly revenue missing',
      body: 'Enter the revenue of 11/2026 to estimate the DAS.',
    })
  })

  it('asks for the revenue and names the shortfall together', () => {
    expect(ALERT_TEXTS.TAX_RESERVE_SHORT(missing).body).toBe(
      'Lance a receita de 11/2026 para estimar o DAS. Faltam R$ 500,00 na reserva da PJ para as guias e contas até 18/12.',
    )
    expect(ALERT_TEXTS_EN.TAX_RESERVE_SHORT(missing).body).toBe(
      'Enter the revenue of 11/2026 to estimate the DAS. R$ 500,00 short in the company reserve for the guides and bills due by 18/12.',
    )
  })
})
