import { describe, expect, it } from 'vitest'
import { type Bill, Money } from '@cashdeck/domain'
import { NotFoundError } from '@/errors/errors'
import { type InternalTransfer } from '@/ports/records'
import { account, bill, fullDeps } from '@/testing/deps.test-helpers'
import { TENANT } from '@/testing/scenario.test-helpers'
import { makeSetAutoDebit } from '@/use-cases/auto-debit'
import { makeGetBill } from '@/use-cases/bills'
import { makeMonthlyClose } from '@/use-cases/monthly-close'
import { makePayroll } from '@/use-cases/payroll'
import { dasFor, makeRevenue } from '@/use-cases/revenue'

// December 2026: the close is of competence 2026-11, whose guides fall due
// in December.
const TODAY = '2026-12-10'
const COMPETENCE = '2026-11'
const DAS_CODE = `858600000118250${'0328'}${'0'.repeat(25)}`
const DARF_CODE = `858100000104002${'0385'}${'0'.repeat(25)}`
const DAS = 118_250
const DARF = 104_002
const NET = 496_000
const RESERVE = DAS + DARF

type Options = {
  today?: string
  cash?: number
  gross?: number | null
  revenue?: boolean
  guides?: boolean
}

async function setup(options: Options = {}) {
  const deps = fullDeps()
  deps.clock.set(new Date(`${options.today ?? TODAY}T12:00:00Z`))
  await deps.accounts.save(
    account({
      id: 'pj-chk',
      entityId: 'pj',
      balance: Money.of(options.cash ?? 1_000_000),
    }),
  )
  if (options.gross !== null) {
    await makePayroll(deps).save(TENANT, COMPETENCE, {
      proLaboreCents: options.gross ?? 600_000,
      salariesCents: 0,
      fgtsCents: 0,
    })
  }
  if (options.revenue) {
    await makeRevenue(deps).save(TENANT, COMPETENCE, {
      domesticCents: 2_000_000,
      exportCents: 0,
    })
  }
  if (options.guides !== false) {
    await deps.bills.save(guide('das', DAS_CODE, DAS, '2026-12-21'))
    await deps.bills.save(guide('darf', DARF_CODE, DARF, '2026-12-18'))
  }
  return deps
}

function guide(
  id: string,
  code: string,
  cents: number,
  dueDate: string,
  overrides: Partial<Bill> = {},
): Bill {
  return bill({
    id,
    entityId: 'pj',
    kind: 'TAX_BARCODE',
    code,
    status: 'OPEN',
    amount: Money.of(cents),
    dueDate,
    ...overrides,
  })
}

const transfer = (
  id: string,
  kind: InternalTransfer['kind'],
  cents: number,
  day: string,
): InternalTransfer => ({
  id,
  tenantId: TENANT,
  kind,
  amount: Money.of(cents),
  at: new Date(`${day}T12:00:00Z`),
  rail: 'PIX',
  fromAccountId: 'pj-chk',
  toAccountId: 'pf-chk',
  document: null,
})

const run = (deps: Awaited<ReturnType<typeof setup>>, month?: string) =>
  makeMonthlyClose(deps)(TENANT, month)

describe('monthly company close', () => {
  it('criterion 1: the gross, the guides and the cash give the net pro-labore, the reserve and the distribution', async () => {
    const deps = await setup()

    const view = await run(deps, COMPETENCE)

    expect(view.competence).toBe(COMPETENCE)
    expect(view.cash).toMatchObject({ cents: 1_000_000, currency: 'BRL' })
    expect(view.reserve.cents).toBe(222_252)
    expect(view.pending.cents).toBe(0)
    expect(view.revenueMissing).toBe(false)
    expect(view.steps).toHaveLength(2)
    expect(view.steps[0]).toMatchObject({
      order: 1,
      kind: 'PRO_LABORE',
      amount: { cents: NET },
      recorded: { cents: 0 },
      left: { cents: NET },
    })
    expect(view.steps[1]).toMatchObject({
      order: 2,
      kind: 'PROFIT_DISTRIBUTION',
      amount: { cents: 281_748 },
      recorded: { cents: 0 },
      left: { cents: 281_748 },
    })
  })

  it('criterion 1: cash sums the company cash accounts, the reserve included', async () => {
    const deps = await setup({ cash: 500_000 })
    await deps.accounts.save(
      account({
        id: 'pj-reserve',
        entityId: 'pj',
        isReserve: true,
        balance: Money.of(300_000),
      }),
    )
    await deps.accounts.save(
      account({
        id: 'pj-sav',
        entityId: 'pj',
        type: 'SAVINGS',
        balance: Money.of(200_000),
      }),
    )

    const view = await run(deps, COMPETENCE)

    expect(view.cash.cents).toBe(1_000_000)
  })

  it('criterion 1: cards, investments, foreign currency and personal accounts are not cash', async () => {
    const deps = await setup({ cash: 500_000 })
    await deps.accounts.save(
      account({ id: 'card', entityId: 'pj', type: 'CREDIT_CARD' }),
    )
    await deps.accounts.save(
      account({ id: 'inv', entityId: 'pj', type: 'INVESTMENT' }),
    )
    await deps.accounts.save(
      account({
        id: 'usd',
        entityId: 'pj',
        balance: Money.of(900_000, 'USD'),
      }),
    )
    await deps.accounts.save(
      account({ id: 'pf-chk', entityId: 'pf', balance: Money.of(700_000) }),
    )

    const view = await run(deps, COMPETENCE)

    expect(view.cash.cents).toBe(500_000)
  })

  it('criterion 2: a paid guide counts zero in the reserve', async () => {
    const deps = await setup()
    await deps.bills.save(
      guide('das', DAS_CODE, DAS, '2026-12-21', { status: 'PAID' }),
    )

    const view = await run(deps, COMPETENCE)

    expect(view.reserve.cents).toBe(DARF)
    expect(view.steps[1]?.left?.cents).toBe(1_000_000 - DARF - NET)
  })

  it('criterion 2: a registered guide replaces its estimate, never counted twice', async () => {
    const deps = await setup({ revenue: true, guides: false })
    await deps.bills.save(guide('das', DAS_CODE, DAS, '2026-12-21'))

    const view = await run(deps, COMPETENCE)

    expect(view.reserve.cents).toBe(DAS + DARF)
  })

  it('criterion 2: with no DAS registered the known revenue sets the DAS estimate', async () => {
    const deps = await setup({ revenue: true, guides: false })

    const view = await run(deps, COMPETENCE)

    expect(view.revenueMissing).toBe(false)
    const estimate = await dasFor(deps, TENANT, 'pj', COMPETENCE)
    expect(view.reserve.cents).toBe(estimate.amount.cents + DARF)
  })

  it('criterion 2: the guide in any unpaid status is counted', async () => {
    for (const status of [
      'NEEDS_CONFIRMATION',
      'PROCESSING',
      'AWAITING_BANK_APPROVAL',
      'ASSISTED',
    ] as const) {
      const deps = await setup()
      await deps.bills.save(
        guide('das', DAS_CODE, DAS, '2026-12-21', { status }),
      )

      const view = await run(deps, COMPETENCE)

      expect([status, view.reserve.cents]).toEqual([status, RESERVE])
    }
  })

  it('criterion 2: a guide due outside the month after the competence is not of this close', async () => {
    const deps = await setup({ revenue: true, guides: false })
    await deps.bills.save(guide('das', DAS_CODE, DAS, '2026-11-20'))
    await deps.bills.save(guide('later', DAS_CODE, DAS, '2027-01-20'))

    const view = await run(deps, COMPETENCE)

    const estimate = await dasFor(deps, TENANT, 'pj', COMPETENCE)
    expect(view.reserve.cents).toBe(estimate.amount.cents + DARF)
  })

  it('criterion 3: unknown revenue and no DAS leaves the distribution open but still plans the pro-labore', async () => {
    const deps = await setup({ guides: false })

    const view = await run(deps, COMPETENCE)

    expect(view.revenueMissing).toBe(true)
    expect(view.reserve.cents).toBe(DARF)
    expect(view.steps[0]).toMatchObject({
      amount: { cents: NET },
      left: { cents: NET },
    })
    expect(view.steps[1]?.amount).toBeNull()
    expect(view.steps[1]?.left).toBeNull()
  })

  it('criterion 3: a registered DAS settles the revenue without any entered', async () => {
    const deps = await setup()

    const view = await run(deps, COMPETENCE)

    expect(view.revenueMissing).toBe(false)
    expect(view.steps[1]?.left).not.toBeNull()
  })

  it('criterion 4: pro-labore transfers of the next month fill step one and drop what is left', async () => {
    const deps = await setup()
    await deps.transfers.save(
      transfer('a', 'PRO_LABORE', 200_000, '2026-12-03'),
    )
    await deps.transfers.save(
      transfer('b', 'PRO_LABORE', 296_000, '2026-12-09'),
    )

    const view = await run(deps, COMPETENCE)

    expect(view.steps[0]).toMatchObject({
      amount: { cents: NET },
      recorded: { cents: 496_000 },
      left: { cents: 0 },
    })
  })

  it('criterion 4: a partial pro-labore leaves the rest', async () => {
    const deps = await setup({ cash: 900_000 })
    await deps.transfers.save(
      transfer('a', 'PRO_LABORE', 100_000, '2026-12-03'),
    )

    const view = await run(deps, COMPETENCE)

    expect(view.steps[0]).toMatchObject({
      recorded: { cents: 100_000 },
      left: { cents: NET - 100_000 },
    })
    expect(view.steps[1]?.left?.cents).toBe(281_748)
  })

  it('criterion 4: distribution transfers fill step two and the amount is recorded plus left', async () => {
    const deps = await setup()
    await deps.transfers.save(
      transfer('d', 'PROFIT_DISTRIBUTION', 50_000, '2026-12-05'),
    )

    const view = await run(deps, COMPETENCE)

    expect(view.steps[1]).toMatchObject({
      recorded: { cents: 50_000 },
      left: { cents: 281_748 },
      amount: { cents: 331_748 },
    })
  })

  it('criterion 4: transfers of the competence month or the month after next do not count', async () => {
    const deps = await setup()
    await deps.transfers.save(
      transfer('n', 'PRO_LABORE', 100_000, '2026-11-20'),
    )
    await deps.transfers.save(
      transfer('m', 'PRO_LABORE', 100_000, '2027-01-15'),
    )
    await deps.transfers.save(
      transfer('x', 'PROFIT_DISTRIBUTION', 90_000, '2026-11-20'),
    )
    await deps.transfers.save(
      transfer('y', 'PROFIT_DISTRIBUTION', 90_000, '2027-01-15'),
    )

    const view = await run(deps, COMPETENCE)

    expect(view.steps[0]?.recorded.cents).toBe(0)
    expect(view.steps[1]?.recorded.cents).toBe(0)
  })

  it('criterion 4: a capital contribution is ignored', async () => {
    const deps = await setup()
    await deps.transfers.save(
      transfer('c', 'CAPITAL_CONTRIBUTION', 400_000, '2026-12-04'),
    )

    const view = await run(deps, COMPETENCE)

    expect(view.steps[0]?.recorded.cents).toBe(0)
    expect(view.steps[1]?.recorded.cents).toBe(0)
    expect(view.steps[1]?.left?.cents).toBe(281_748)
  })

  it('criterion 5: cash below the need leaves a zero distribution, never negative', async () => {
    const deps = await setup({ cash: 100_000 })

    const view = await run(deps, COMPETENCE)

    expect(view.steps[1]?.left?.cents).toBe(0)
    expect(view.steps[1]?.amount?.cents).toBe(0)
  })

  it('criterion 5: more pro-labore sent than the net leaves zero, not a negative', async () => {
    const deps = await setup()
    await deps.transfers.save(
      transfer('a', 'PRO_LABORE', NET + 5_000, '2026-12-03'),
    )

    const view = await run(deps, COMPETENCE)

    expect(view.steps[0]?.left.cents).toBe(0)
    expect(view.steps[0]?.recorded.cents).toBe(NET + 5_000)
  })

  it('criterion 6: another open company bill due in the month lowers the distribution', async () => {
    const deps = await setup()
    await deps.bills.save(
      bill({
        id: 'rent',
        entityId: 'pj',
        dueDate: '2026-12-15',
        amount: Money.of(20_000),
      }),
    )

    const view = await run(deps, COMPETENCE)

    expect(view.pending.cents).toBe(20_000)
    expect(view.steps[1]?.left?.cents).toBe(281_748 - 20_000)
  })

  it('criterion 6: an overdue bill and one due on the last day both count', async () => {
    const deps = await setup()
    await deps.bills.save(
      bill({
        id: 'late',
        entityId: 'pj',
        dueDate: '2026-10-30',
        amount: Money.of(10_000),
      }),
    )
    await deps.bills.save(
      bill({
        id: 'edge',
        entityId: 'pj',
        dueDate: '2026-12-31',
        amount: Money.of(5_000),
      }),
    )

    const view = await run(deps, COMPETENCE)

    expect(view.pending.cents).toBe(15_000)
  })

  it('criterion 6: a bill due after the month, a paid bill and a personal bill never count', async () => {
    const deps = await setup()
    await deps.bills.save(
      bill({
        id: 'after',
        entityId: 'pj',
        dueDate: '2027-01-01',
        amount: Money.of(9_000),
      }),
    )
    await deps.bills.save(
      bill({
        id: 'paid',
        entityId: 'pj',
        status: 'PAID',
        dueDate: '2026-12-10',
        amount: Money.of(7_000),
      }),
    )
    await deps.bills.save(
      bill({
        id: 'personal',
        entityId: 'pf',
        dueDate: '2026-12-10',
        amount: Money.of(5_000),
      }),
    )

    const view = await run(deps, COMPETENCE)

    expect(view.pending.cents).toBe(0)
    expect(view.steps[1]?.left?.cents).toBe(281_748)
  })

  it('criterion 6: a bill the bank debits by itself still counts', async () => {
    const deps = await setup()
    await deps.bills.save(
      bill({
        id: 'debit',
        entityId: 'pj',
        dueDate: '2026-12-15',
        amount: Money.of(50_000),
      }),
    )
    await makeSetAutoDebit(deps, makeGetBill(deps))(TENANT, 'debit', true)

    const view = await run(deps, COMPETENCE)

    expect(view.pending.cents).toBe(50_000)
  })

  it('criterion 2: a guide the bank debits by itself stays in the reserve until paid', async () => {
    const deps = await setup()
    await makeSetAutoDebit(deps, makeGetBill(deps))(TENANT, 'das', true)

    const view = await run(deps, COMPETENCE)

    expect(view.reserve.cents).toBe(RESERVE)
  })

  it('criterion 6: a government guide of another kind is a pending bill, not a guide', async () => {
    const deps = await setup()
    await deps.bills.save(
      guide(
        'fee',
        `858000000025000${'0179'}${'0'.repeat(25)}`,
        25_000,
        '2026-12-15',
      ),
    )

    const view = await run(deps, COMPETENCE)

    expect(view.pending.cents).toBe(25_000)
    expect(view.reserve.cents).toBe(RESERVE)
  })

  it('criterion 7: without a month it closes the previous calendar month', async () => {
    const deps = await setup()

    const view = await run(deps)

    expect(view.competence).toBe(COMPETENCE)
    expect(view.reserve.cents).toBe(RESERVE)
  })

  it('criterion 7: in January the default is December of the previous year', async () => {
    const deps = await setup({ today: '2027-01-12', guides: false })
    await makePayroll(deps).save(TENANT, '2026-12', {
      proLaboreCents: 600_000,
      salariesCents: 0,
      fgtsCents: 0,
    })
    await deps.bills.save(guide('das', DAS_CODE, DAS, '2027-01-20'))
    await deps.transfers.save(
      transfer('a', 'PRO_LABORE', 100_000, '2027-01-05'),
    )

    const view = await run(deps)

    expect(view.competence).toBe('2026-12')
    expect(view.reserve.cents).toBe(DAS + DARF)
    expect(view.steps[0]?.recorded.cents).toBe(100_000)
  })

  it('criterion 7: a tenant with no company is not found', async () => {
    const deps = await setup()

    await expect(
      makeMonthlyClose(deps)('no-company', COMPETENCE),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  it('uses the latest pro-labore up to the month, skipping a zero one and a later one', async () => {
    const deps = await setup({ gross: null, guides: false })
    for (const [month, cents] of [
      ['2026-09', 600_000],
      ['2026-11', 0],
      ['2026-12', 900_000],
    ] as const) {
      await makePayroll(deps).save(TENANT, month, {
        proLaboreCents: cents,
        salariesCents: 0,
        fgtsCents: 0,
      })
    }

    const view = await run(deps, COMPETENCE)

    expect(view.steps[0]?.amount.cents).toBe(NET)
  })

  it('criterion 8: with no pro-labore on file the first step is zero', async () => {
    const deps = await setup({ gross: null, revenue: true })

    const view = await run(deps, COMPETENCE)

    expect(view.steps[0]).toMatchObject({
      amount: { cents: 0 },
      recorded: { cents: 0 },
      left: { cents: 0 },
    })
  })
})
