import { describe, expect, it } from 'vitest'
import { Money } from '@cashdeck/domain'
import { fullDeps, invoice } from '@/testing/deps.test-helpers'
import { TENANT } from '@/testing/scenario.test-helpers'
import { makeIssueInvoice } from '@/use-cases/invoices'
import { makePayroll } from '@/use-cases/payroll'
import { dasFor, makeRevenue } from '@/use-cases/revenue'
import { addMonths } from '@/use-cases/shared'

const PREVIOUS_YEAR = Array.from({ length: 12 }, (_, i) =>
  addMonths('2026-10', -1 - i),
)

async function seedYear(
  deps: ReturnType<typeof fullDeps>,
  proLaboreCents = 450_000,
) {
  const revenue = makeRevenue(deps)
  const payroll = makePayroll(deps)
  for (const month of PREVIOUS_YEAR) {
    await revenue.save(TENANT, month, {
      domesticCents: 1_600_000,
      exportCents: 0,
    })
    await payroll.save(TENANT, month, {
      proLaboreCents,
      salariesCents: 0,
      fgtsCents: 0,
    })
  }
  return revenue
}

describe('revenue', () => {
  it('leaves the ISS rate open until a year of payroll exists', async () => {
    const deps = fullDeps()
    await deps.invoices.save(invoice({ id: 'i', competence: '2026-09' }))
    await deps.invoices.save(
      invoice({ id: 'x', competence: '2026-08', isExport: true }),
    )
    const sheet = await makeRevenue(deps).sheet(TENANT)
    expect(sheet.months).toHaveLength(12)
    expect(sheet.months[0]).toMatchObject({
      month: '2026-09-01',
      domestic: { cents: 100000 },
      entered: true,
    })
    expect(sheet.domesticRbt12.cents).toBe(100000)
    expect(sheet.exportRbt12.cents).toBe(100000)
    expect([sheet.annex, sheet.issRatePercent]).toEqual(['V', null])
  })

  it('criterion 6: an issued USD export counts at its typed BRL total, not at a rate', async () => {
    const deps = fullDeps()
    await deps.invoices.save(
      invoice({
        id: 'usd',
        competence: '2026-09',
        isExport: true,
        amount: Money.of(239900, 'USD'),
        brlAmountCents: 1205815,
      }),
    )
    const sheet = await makeRevenue(deps).sheet(TENANT)
    expect(sheet.months[0]).toMatchObject({
      month: '2026-09-01',
      exports: { cents: 1205815 },
      domestic: { cents: 0 },
    })
    expect(sheet.exportRbt12.cents).toBe(1205815)
  })

  it('prices ISS from the domestic RBT12 of entered months and invoices', async () => {
    const deps = fullDeps()
    const revenue = await seedYear(deps)
    const sheet = await revenue.sheet(TENANT)
    expect(sheet.months.every(month => month.entered)).toBe(true)
    expect(sheet.domesticRbt12.cents).toBe(19_200_000)
    expect([sheet.annex, sheet.issRatePercent]).toEqual(['III', 2.02])
    await deps.invoices.save(invoice({ id: 'i', competence: '2026-09' }))
    const mixed = await revenue.sheet(TENANT)
    expect(mixed.months[0]?.domestic.cents).toBe(100_000)
  })

  it('note wins 2: a domestic invoice drops the whole hand entry, exports too', async () => {
    const deps = fullDeps()
    await makeRevenue(deps).save(TENANT, '2026-09', {
      domesticCents: 0,
      exportCents: 500_000,
    })
    await deps.invoices.save(invoice({ id: 'i', competence: '2026-09' }))
    const sheet = await makeRevenue(deps).sheet(TENANT)
    expect(sheet.months[0]).toMatchObject({
      domestic: { cents: 100_000 },
      exports: { cents: 0 },
      entered: true,
    })
    expect(sheet.exportRbt12.cents).toBe(0)
  })

  it('note wins 3: a month with only a hand entry keeps it and is entered', async () => {
    const deps = fullDeps()
    await makeRevenue(deps).save(TENANT, '2026-09', {
      domesticCents: 1_600_000,
      exportCents: 500_000,
    })
    const sheet = await makeRevenue(deps).sheet(TENANT)
    expect(sheet.months[0]).toMatchObject({
      domestic: { cents: 1_600_000 },
      exports: { cents: 500_000 },
      entered: true,
    })
  })

  it('note wins 1: the hand entry of other months stays while one month is replaced', async () => {
    const deps = fullDeps()
    const revenue = makeRevenue(deps)
    await revenue.save(TENANT, '2026-08', {
      domesticCents: 1_600_000,
      exportCents: 0,
    })
    await revenue.save(TENANT, '2026-09', {
      domesticCents: 1_600_000,
      exportCents: 0,
    })
    await deps.invoices.save(invoice({ id: 'i', competence: '2026-09' }))
    const sheet = await revenue.sheet(TENANT)
    expect(sheet.months[0]?.domestic.cents).toBe(100_000)
    expect(sheet.months[1]?.domestic.cents).toBe(1_600_000)
    expect(sheet.domesticRbt12.cents).toBe(1_700_000)
  })

  it('counts the CPP inside the DAS as payroll for Fator R', async () => {
    const deps = fullDeps()
    const above = await (await seedYear(deps, 420_000)).sheet(TENANT)
    expect(above.annex).toBe('III')
    const below = await (await seedYear(fullDeps(), 380_000)).sheet(TENANT)
    expect(below.annex).toBe('V')
    const sheet = await makePayroll(deps).sheet(TENANT)
    expect(sheet.cpp12.cents).toBe(458_304)
  })

  it('prices ISS from the declared annex while payroll is short', async () => {
    const deps = fullDeps()
    const revenue = makeRevenue(deps)
    const payroll = makePayroll(deps)
    for (const month of PREVIOUS_YEAR) {
      await revenue.save(TENANT, month, {
        domesticCents: 1_600_000,
        exportCents: 0,
      })
    }
    const declared = await payroll.declare(TENANT, { annex: 'III' })
    expect(declared.declaredAnnex).toBe('III')
    const sheet = await revenue.sheet(TENANT)
    expect([sheet.annex, sheet.issRatePercent]).toEqual(['III', 2.02])
    const cleared = await payroll.declare(TENANT, { annex: null })
    expect(cleared.declaredAnnex).toBeNull()
    const open = await revenue.sheet(TENANT)
    expect([open.annex, open.issRatePercent]).toEqual(['V', null])
  })

  it('keeps the declared annex over a full year of payroll', async () => {
    const deps = fullDeps()
    const revenue = await seedYear(deps)
    const computed = await revenue.sheet(TENANT)
    expect([computed.annex, computed.issRatePercent]).toEqual(['III', 2.02])
    await makePayroll(deps).declare(TENANT, { annex: 'V' })
    const declared = await revenue.sheet(TENANT)
    expect(declared.annex).toBe('V')
  })

  it('sends the rate with a domestic invoice and none with an export', async () => {
    const deps = fullDeps()
    await seedYear(deps)
    await deps.invoices.saveClient({
      id: 'client',
      tenantId: TENANT,
      entityId: 'pj',
      name: 'Client Inc',
      taxId: null,
      country: 'US',
      address: null,
    })
    const issue = makeIssueInvoice(deps)
    await deps.invoices.save(
      invoice({ id: 'd', status: 'DRAFT', competence: '2026-10' }),
    )
    await deps.invoices.save(
      invoice({
        id: 'e',
        status: 'DRAFT',
        competence: '2026-10',
        isExport: true,
      }),
    )
    await issue(TENANT, 'd')
    await issue(TENANT, 'e')
    expect(deps.issuer.drafts.map(draft => draft.issRatePercent)).toEqual([
      2.02,
      null,
    ])
  })
})

describe('dasFor', () => {
  async function declared() {
    const deps = fullDeps()
    await makePayroll(deps).declare(TENANT, { annex: 'III' })
    return deps
  }

  it('is unknown, and zero, when the competence has no revenue at all', async () => {
    const deps = await declared()
    const result = await dasFor(deps, TENANT, 'pj', '2026-11')
    expect([result.known, result.amount.cents]).toEqual([false, 0])
  })

  it('ignores cancelled invoices', async () => {
    const deps = await declared()
    await deps.invoices.save(
      invoice({ id: 'gone', competence: '2026-11', status: 'CANCELLED' }),
    )
    const result = await dasFor(deps, TENANT, 'pj', '2026-11')
    expect([result.known, result.amount.cents]).toEqual([false, 0])
  })

  it('ignores drafts and invoices of another competence', async () => {
    const deps = await declared()
    await deps.invoices.save(
      invoice({ id: 'draft', competence: '2026-11', status: 'DRAFT' }),
    )
    await deps.invoices.save(invoice({ id: 'other', competence: '2026-10' }))
    const result = await dasFor(deps, TENANT, 'pj', '2026-11')
    expect(result.known).toBe(false)
  })

  it('prices an issued invoice of the competence', async () => {
    const deps = await declared()
    await deps.invoices.save(
      invoice({
        id: 'issued',
        competence: '2026-11',
        amount: Money.of(2_000_000),
      }),
    )
    const result = await dasFor(deps, TENANT, 'pj', '2026-11')
    expect([result.known, result.amount.cents]).toEqual([true, 120_000])
  })

  it('counts a manual revenue entry as known', async () => {
    const deps = await declared()
    await makeRevenue(deps).save(TENANT, '2026-11', {
      domesticCents: 2_000_000,
      exportCents: 0,
    })
    const result = await dasFor(deps, TENANT, 'pj', '2026-11')
    expect([result.known, result.amount.cents]).toEqual([true, 120_000])
  })

  it('treats an entry of zero as known revenue of zero', async () => {
    const deps = await declared()
    await makeRevenue(deps).save(TENANT, '2026-11', {
      domesticCents: 0,
      exportCents: 0,
    })
    const result = await dasFor(deps, TENANT, 'pj', '2026-11')
    expect([result.known, result.amount.cents]).toEqual([true, 0])
  })

  it('rounds once over the month total, not per invoice', async () => {
    const deps = await declared()
    for (const id of ['a', 'b', 'c']) {
      await deps.invoices.save(
        invoice({ id, competence: '2026-11', amount: Money.of(1_111) }),
      )
    }
    const result = await dasFor(deps, TENANT, 'pj', '2026-11')
    expect(result.amount.cents).toBe(200)
  })

  it('note wins 6: a month with both a hand entry and an issued invoice is priced from the invoice', async () => {
    const deps = await declared()
    await makeRevenue(deps).save(TENANT, '2026-11', {
      domesticCents: 5_000_000,
      exportCents: 0,
    })
    await deps.invoices.save(
      invoice({
        id: 'issued',
        competence: '2026-11',
        amount: Money.of(2_000_000),
      }),
    )
    const result = await dasFor(deps, TENANT, 'pj', '2026-11')
    expect([result.known, result.amount.cents]).toEqual([true, 120_000])
  })

  it('note wins 5: cancelled and draft invoices leave the hand entry in force', async () => {
    const deps = await declared()
    await makeRevenue(deps).save(TENANT, '2026-11', {
      domesticCents: 2_000_000,
      exportCents: 0,
    })
    await deps.invoices.save(
      invoice({ id: 'gone', competence: '2026-11', status: 'CANCELLED' }),
    )
    await deps.invoices.save(
      invoice({ id: 'draft', competence: '2026-11', status: 'DRAFT' }),
    )
    const result = await dasFor(deps, TENANT, 'pj', '2026-11')
    expect([result.known, result.amount.cents]).toEqual([true, 120_000])
  })

  it('note wins 4 and focus 2: an issued export worth zero BRL still makes the month known', async () => {
    const deps = await declared()
    await deps.invoices.save(
      invoice({
        id: 'usd',
        competence: '2026-11',
        isExport: true,
        amount: Money.of(239900, 'USD'),
      }),
    )
    const result = await dasFor(deps, TENANT, 'pj', '2026-11')
    expect([result.known, result.amount.cents]).toEqual([true, 0])
  })
})
