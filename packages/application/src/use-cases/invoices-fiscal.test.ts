import { describe, expect, it } from 'vitest'
import {
  createFinancialEntity,
  Money,
  type TaxRegime,
  ValidationError,
} from '@cashdeck/domain'
import { ConflictError } from '@/errors/errors'
import { type InvoiceDraft } from '@/ports/providers'
import { type Invoice } from '@/ports/records'
import { fullDeps, invoice } from '@/testing/deps.test-helpers'
import { FakeInvoiceIssuer } from '@/testing/providers'
import { TENANT } from '@/testing/scenario.test-helpers'
import {
  ISSUER_COLLECTION,
  makeIssueInvoice,
  makeIssuerSetup,
} from '@/use-cases/invoices'
import { makeInvoiceDrafts } from '@/use-cases/invoice-drafts'
import { makePayroll } from '@/use-cases/payroll'

const SETUP = {
  kind: 'NATIONAL' as const,
  city: 'Cidade Exemplo',
  municipalRegistration: '12345',
  serviceCode: '01.07',
}

const FULL = { cityCode: '4205407', cTribNac: '010701' }

const CNPJ = '11222333000181'

type Options = {
  numbering?: 'DPS' | 'ISSUER'
  regime?: TaxRegime
  setup?: Record<string, unknown> | null
  annex?: 'III' | 'V' | null
  country?: string
  isExport?: boolean
  competence?: string
}

async function scenario(options: Options = {}) {
  const deps = fullDeps()
  const issuer = new FakeInvoiceIssuer(options.numbering ?? 'DPS')
  const wired = { ...deps, issuer }
  const regime = options.regime ?? 'SIMPLES_NACIONAL'
  await deps.entities.save(
    createFinancialEntity({
      id: 'pj',
      tenantId: TENANT,
      kind: 'PJ',
      name: 'Company',
      taxId: CNPJ,
      taxRegime: regime,
    }),
  )
  const setup = options.setup === undefined ? FULL : options.setup
  if (setup !== null) {
    await deps.documents.put(TENANT, ISSUER_COLLECTION, 'pj', {
      certificateName: null,
      certificateExpiresOn: null,
      certificateFingerprint: null,
      ...SETUP,
      ...setup,
    })
  }
  if (options.annex !== null && regime === 'SIMPLES_NACIONAL') {
    await makePayroll(deps).declare(TENANT, { annex: options.annex ?? 'III' })
  }
  const country = options.country ?? 'BR'
  await deps.invoices.saveClient({
    id: 'client',
    tenantId: TENANT,
    entityId: 'pj',
    name: 'Client Example',
    taxId: country === 'BR' ? '52998224725' : 'NIF-123456789',
    country,
    address: null,
  })
  await deps.invoices.save(
    invoice({
      id: 'd',
      status: 'DRAFT',
      serviceCode: '01.07',
      competence: options.competence ?? '2026-10',
      isExport: options.isExport ?? false,
      brlAmountCents: null,
    }),
  )
  const reserved: string[] = []
  const reserve = deps.invoices.reserveDpsNumber.bind(deps.invoices)
  deps.invoices.reserveDpsNumber = async (tenantId, id, series, expected) => {
    reserved.push(id)
    return reserve(tenantId, id, series, expected)
  }
  return { deps, wired, issuer, reserved }
}

function fiscalOf(draft: InvoiceDraft | undefined) {
  return draft?.fiscal
}

describe('issuer setup fiscal codes', () => {
  it('stores the city code and the national code without dots', async () => {
    const deps = fullDeps()
    await deps.entities.save(
      createFinancialEntity({
        id: 'pj',
        tenantId: TENANT,
        kind: 'PJ',
        name: 'Company',
        taxId: CNPJ,
        taxRegime: 'SIMPLES_NACIONAL',
      }),
    )
    const setup = makeIssuerSetup(deps)
    const saved = await setup.save(TENANT, {
      ...SETUP,
      cityCode: '4205407',
      cTribNac: '010701',
    })
    expect(saved).toMatchObject({ cityCode: '4205407', cTribNac: '010701' })
    expect(await setup.get(TENANT)).toMatchObject({
      cityCode: '4205407',
      cTribNac: '010701',
    })
  })

  it('reads both codes as null from a document saved without them', async () => {
    const { deps } = await scenario({ setup: {}, numbering: 'ISSUER' })
    const view = await makeIssuerSetup(deps).get(TENANT)
    expect(view?.cityCode).toBeNull()
    expect(view?.cTribNac).toBeNull()
  })

  it('keeps the stored codes when a later save omits them', async () => {
    const { deps } = await scenario()
    const again = await makeIssuerSetup(deps).save(TENANT, {
      ...SETUP,
      city: 'Outra Cidade',
    })
    expect(again.cityCode).toBe('4205407')
    expect(again.cTribNac).toBe('010701')
  })
})

describe('issuing with a DPS issuer needs a complete fiscal profile', () => {
  it('sends the profile of the configured issuer in the draft', async () => {
    const { wired, issuer } = await scenario()
    await makeIssueInvoice(wired)(TENANT, 'd')
    expect(fiscalOf(issuer.drafts[0])).toEqual({
      cnpj: CNPJ,
      municipalRegistration: '12345',
      cityCode: '4205407',
      cTribNac: '010701',
      nbs: null,
      taxRegime: 'SIMPLES_NACIONAL',
      simplesRatePercent: 6,
    })
    expect(issuer.drafts[0]).toMatchObject({
      competence: '2026-10',
      clientCountry: 'BR',
    })
  })

  it('sends the NBS code the setup names', async () => {
    const { wired, issuer } = await scenario({
      setup: { ...FULL, nbs: '115022000' },
    })
    await makeIssueInvoice(wired)(TENANT, 'd')
    expect(fiscalOf(issuer.drafts[0])?.nbs).toBe('115022000')
    expect((await makeIssuerSetup(wired).get(TENANT))?.nbs).toBe('115022000')
  })

  it('reserves nothing for a draft the issuer would refuse', async () => {
    const { wired, issuer, reserved } = await scenario()
    const seen: unknown[] = []
    Object.assign(issuer, {
      validate: (draft: { dps: unknown }) => {
        seen.push(draft.dps)
        throw new ValidationError('Currency JPY cannot be exported yet.')
      },
    })
    await expect(makeIssueInvoice(wired)(TENANT, 'd')).rejects.toThrow(
      'Currency JPY',
    )
    expect(seen).toEqual([null])
    expect(reserved).toEqual([])
    expect(issuer.drafts).toHaveLength(0)
  })

  it('refuses a setup without a city code and reserves nothing', async () => {
    const { wired, issuer, reserved } = await scenario({ setup: {} })
    const attempt = makeIssueInvoice(wired)(TENANT, 'd')
    await expect(attempt).rejects.toBeInstanceOf(ValidationError)
    await expect(attempt).rejects.toThrow(/city\s?code/i)
    expect(reserved).toEqual([])
    expect(issuer.drafts).toHaveLength(0)
  })

  it('refuses a setup without a national service code and reserves nothing', async () => {
    const { wired, issuer, reserved } = await scenario({
      setup: { cityCode: '4205407' },
    })
    const attempt = makeIssueInvoice(wired)(TENANT, 'd')
    await expect(attempt).rejects.toBeInstanceOf(ValidationError)
    await expect(attempt).rejects.toThrow(/cTribNac/i)
    expect(reserved).toEqual([])
    expect(issuer.drafts).toHaveLength(0)
  })

  it('refuses a setup without a municipal registration and reserves nothing', async () => {
    const { wired, reserved } = await scenario({
      setup: { ...FULL, municipalRegistration: '' },
    })
    const attempt = makeIssueInvoice(wired)(TENANT, 'd')
    await expect(attempt).rejects.toBeInstanceOf(ValidationError)
    await expect(attempt).rejects.toThrow(/municipal registration/i)
    expect(reserved).toEqual([])
  })

  it('refuses when no issuer setup was saved at all and reserves nothing', async () => {
    const { wired, reserved } = await scenario({ setup: null })
    await expect(makeIssueInvoice(wired)(TENANT, 'd')).rejects.toBeInstanceOf(
      ValidationError,
    )
    expect(reserved).toEqual([])
  })

  it('leaves the draft without a number after a refusal', async () => {
    const { deps, wired } = await scenario({ setup: {} })
    await expect(makeIssueInvoice(wired)(TENANT, 'd')).rejects.toThrow()
    expect(await deps.invoices.findById(TENANT, 'd')).toMatchObject({
      status: 'DRAFT',
      dps: null,
    })
  })

  it('refuses Simples without an annex or twelve months of payroll, before reserving', async () => {
    const { wired, issuer, reserved } = await scenario({ annex: null })
    const attempt = makeIssueInvoice(wired)(TENANT, 'd')
    await expect(attempt).rejects.toBeInstanceOf(ValidationError)
    await expect(attempt).rejects.toThrow(/annex|payroll|simples/i)
    expect(reserved).toEqual([])
    expect(issuer.drafts).toHaveLength(0)
  })

  it('prices the rate from the declared annex when payroll is short', async () => {
    const { wired, issuer } = await scenario({ annex: 'V' })
    await makeIssueInvoice(wired)(TENANT, 'd')
    expect(fiscalOf(issuer.drafts[0])?.simplesRatePercent).toBe(15.5)
  })

  it('gives an export the Simples rate although the ISS quote is skipped', async () => {
    const { wired, issuer } = await scenario({
      country: 'US',
      isExport: true,
    })
    await makeIssueInvoice(wired)(TENANT, 'd')
    const draft = issuer.drafts[0]
    expect(draft?.issRatePercent ?? null).toBeNull()
    expect(draft?.clientCountry).toBe('US')
    expect(fiscalOf(draft)?.simplesRatePercent).toBe(6)
  })

  it('computes the rate for the competence read after the reservation', async () => {
    const { deps, wired, issuer } = await scenario({ competence: '2026-10' })
    await deps.invoices.save(
      invoice({
        id: 'big',
        competence: '2026-11',
        amount: Money.of(25_000_000),
      }),
    )
    const findById = deps.invoices.findById.bind(deps.invoices)
    const reserve = deps.invoices.reserveDpsNumber.bind(deps.invoices)
    let reserved = false
    deps.invoices.reserveDpsNumber = async (tenantId, id, series, expected) => {
      reserved = true
      return reserve(tenantId, id, series, expected)
    }
    deps.invoices.findById = async (tenantId, id) => {
      const found = await findById(tenantId, id)
      return reserved && found?.id === 'd'
        ? { ...found, competence: '2026-12' }
        : found
    }
    await makeIssueInvoice(wired)(TENANT, 'd')
    expect(issuer.drafts[0]?.competence).toBe('2026-12')
    expect(fiscalOf(issuer.drafts[0])?.simplesRatePercent).toBe(7.46)
  })
})

describe('regimes without a Simples rate', () => {
  it.each(['MEI', 'LUCRO_PRESUMIDO', 'LUCRO_REAL'] as const)(
    'issues for %s with a null rate',
    async regime => {
      const { wired, issuer, reserved } = await scenario({ regime })
      await makeIssueInvoice(wired)(TENANT, 'd')
      expect(reserved).toEqual(['d'])
      expect(fiscalOf(issuer.drafts[0])).toMatchObject({
        taxRegime: regime,
        simplesRatePercent: null,
      })
    },
  )
})

describe('an issuer that numbers by itself', () => {
  it('sends no fiscal profile and does not refuse an incomplete setup', async () => {
    const { wired, issuer, reserved } = await scenario({
      numbering: 'ISSUER',
      setup: null,
      annex: null,
    })
    await makeIssueInvoice(wired)(TENANT, 'd')
    expect(issuer.drafts).toHaveLength(1)
    expect(fiscalOf(issuer.drafts[0]) ?? null).toBeNull()
    expect(reserved).toEqual([])
  })
})

describe('the invoice service against the national service code', () => {
  it('refuses a draft whose service is not the cTribNac item, before reserving', async () => {
    const { deps, wired, reserved } = await scenario()
    const draft = await deps.invoices.findById(TENANT, 'd')
    await deps.invoices.save({ ...draft!, serviceCode: '01.02' })
    const attempt = makeIssueInvoice(wired)(TENANT, 'd')
    await expect(attempt).rejects.toBeInstanceOf(ValidationError)
    await expect(attempt).rejects.toThrow(/01\.02.*010701/)
    expect(reserved).toEqual([])
  })

  it.each(['1.07', '010701'])(
    'accepts the service written as %s',
    async code => {
      const { deps, wired, issuer } = await scenario()
      const draft = await deps.invoices.findById(TENANT, 'd')
      await deps.invoices.save({ ...draft!, serviceCode: code })
      await makeIssueInvoice(wired)(TENANT, 'd')
      expect(issuer.drafts).toHaveLength(1)
    },
  )

  it('refuses a service code too short to name an item', async () => {
    const { deps, wired } = await scenario()
    const draft = await deps.invoices.findById(TENANT, 'd')
    await deps.invoices.save({ ...draft!, serviceCode: '01' })
    await expect(makeIssueInvoice(wired)(TENANT, 'd')).rejects.toBeInstanceOf(
      ValidationError,
    )
  })
})

describe('the Simples rate of each market', () => {
  it('prices an export from export revenue, not from domestic revenue', async () => {
    const { deps, wired, issuer } = await scenario({
      country: 'US',
      isExport: true,
    })
    await deps.invoices.save(
      invoice({
        id: 'domestic',
        competence: '2026-05',
        amount: Money.of(25_000_000),
      }),
    )
    await makeIssueInvoice(wired)(TENANT, 'd')
    expect(fiscalOf(issuer.drafts[0])?.simplesRatePercent).toBe(6)
  })

  it('prices a domestic invoice from domestic revenue', async () => {
    const { deps, wired, issuer } = await scenario()
    await deps.invoices.save(
      invoice({
        id: 'domestic',
        competence: '2026-05',
        amount: Money.of(25_000_000),
      }),
    )
    await makeIssueInvoice(wired)(TENANT, 'd')
    expect(fiscalOf(issuer.drafts[0])?.simplesRatePercent).toBe(7.46)
  })
})

describe('a profile that changes while the number is reserved', () => {
  it('keeps the number when the rate turns unknown and issues it once the annex is back', async () => {
    const { deps, wired, issuer } = await scenario()
    const reserve = deps.invoices.reserveDpsNumber.bind(deps.invoices)
    let cleared = false
    deps.invoices.reserveDpsNumber = async (tenantId, id, series, expected) => {
      const number = await reserve(tenantId, id, series, expected)
      if (!cleared) {
        cleared = true
        await makePayroll(deps).declare(TENANT, { annex: null })
      }
      return number
    }
    await expect(makeIssueInvoice(wired)(TENANT, 'd')).rejects.toThrow(
      /annex|payroll/i,
    )
    const held = await deps.invoices.findById(TENANT, 'd')
    expect(held?.dps).not.toBeNull()

    await makePayroll(deps).declare(TENANT, { annex: 'III' })
    await makeIssueInvoice(wired)(TENANT, 'd')
    expect(issuer.drafts[0]?.dps).toEqual(held?.dps)
  })
})

describe('an edit that lands between the pre-check and the reservation', () => {
  const EDITS = [
    ['service code', { serviceCode: '1.07' }],
    ['competence', { competence: '2026-11' }],
    ['export flag', { isExport: true }],
  ] as const

  it.each(EDITS)(
    'refuses to issue when the %s changes and leaves the draft free',
    async (_field, edit) => {
      const { deps, wired, issuer } = await scenario()
      const reserve = deps.invoices.reserveDpsNumber.bind(deps.invoices)
      let edited = false
      deps.invoices.reserveDpsNumber = async (
        tenantId,
        id,
        series,
        expected,
      ) => {
        if (!edited) {
          edited = true
          const found = await deps.invoices.findById(tenantId, id)
          await deps.invoices.save({ ...(found as Invoice), ...edit })
        }
        return reserve(tenantId, id, series, expected)
      }
      const issue = makeIssueInvoice(wired)
      await expect(issue(TENANT, 'd')).rejects.toBeInstanceOf(ConflictError)
      await expect(issue(TENANT, 'd')).resolves.toBeDefined()
      expect(issuer.drafts).toHaveLength(1)
    },
  )

  it.each(EDITS)(
    'keeps the draft unnumbered and editable after a %s race, then numbers it from 1',
    async (_field, edit) => {
      const { deps, wired, issuer } = await scenario()
      const reserve = deps.invoices.reserveDpsNumber.bind(deps.invoices)
      let edited = false
      deps.invoices.reserveDpsNumber = async (
        tenantId,
        id,
        series,
        expected,
      ) => {
        if (!edited) {
          edited = true
          const found = await deps.invoices.findById(tenantId, id)
          await deps.invoices.save({ ...(found as Invoice), ...edit })
        }
        return reserve(tenantId, id, series, expected)
      }
      const issue = makeIssueInvoice(wired)
      await expect(issue(TENANT, 'd')).rejects.toThrow(
        /changed while being issued/i,
      )
      expect(issuer.drafts).toHaveLength(0)
      const kept = await deps.invoices.findById(TENANT, 'd')
      expect(kept?.status).toBe('DRAFT')
      expect(kept?.dps ?? null).toBeNull()
      const updated = await makeInvoiceDrafts(deps).update(TENANT, 'd', {
        amountCents: 5,
      })
      expect(updated.amount.cents).toBe(5)
      await issue(TENANT, 'd')
      expect(issuer.drafts[0]?.dps).toEqual({ series: '1', number: 1 })
    },
  )
})

describe('a draft that already holds its number', () => {
  it('issues again under the same number even when its fields changed since', async () => {
    const { deps, wired, issuer } = await scenario()
    const first = await deps.invoices.reserveDpsNumber(TENANT, 'd', '1', {
      serviceCode: '01.07',
      competence: '2026-10',
      isExport: false,
      currency: 'BRL',
      brlAmountCents: null,
    })
    const held = await deps.invoices.findById(TENANT, 'd')
    await deps.invoices.save({ ...(held as Invoice), serviceCode: '1.07' })
    await makeIssueInvoice(wired)(TENANT, 'd')
    expect(issuer.drafts[0]?.dps).toEqual(first)
    await deps.invoices.save(invoice({ id: 'next', status: 'DRAFT' }))
    expect(
      (
        await deps.invoices.reserveDpsNumber(TENANT, 'next', '1', {
          serviceCode: '01.01',
          competence: '2026-09',
          isExport: false,
          currency: 'BRL',
          brlAmountCents: null,
        })
      )?.number,
    ).toBe(2)
  })
})

describe('the BRL total of an export reaches a DPS issuer', () => {
  async function usdScenario(brlAmountCents: number | null) {
    const ctx = await scenario({ country: 'US', isExport: true })
    const held = await ctx.deps.invoices.findById(TENANT, 'd')
    await ctx.deps.invoices.save({
      ...(held as Invoice),
      amount: Money.of(239900, 'USD'),
      brlAmountCents,
    })
    return ctx
  }

  it('criterion 1: the typed BRL total goes out with the reserved draft', async () => {
    const { wired, issuer, reserved } = await usdScenario(1205815)
    await makeIssueInvoice(wired)(TENANT, 'd')
    expect(reserved).toEqual(['d'])
    expect(issuer.drafts[0]).toMatchObject({
      amountCents: 239900,
      currency: 'USD',
      brlAmountCents: 1205815,
    })
  })

  it('criterion 2: no BRL total reserves nothing and sends nothing', async () => {
    const { wired, issuer, reserved } = await usdScenario(null)
    await expect(makeIssueInvoice(wired)(TENANT, 'd')).rejects.toThrow(
      'A foreign currency invoice needs its BRL total before issuing.',
    )
    expect(reserved).toEqual([])
    expect(issuer.drafts).toHaveLength(0)
  })

  it('review focus: a total cleared between the check and the re-read never goes out', async () => {
    const { deps, wired, issuer, reserved } = await usdScenario(1205815)
    const reserve = deps.invoices.reserveDpsNumber.bind(deps.invoices)
    deps.invoices.reserveDpsNumber = async (tenantId, id, series, expected) => {
      const dps = await reserve(tenantId, id, series, expected)
      const held = await deps.invoices.findById(tenantId, id)
      await deps.invoices.save({ ...(held as Invoice), brlAmountCents: null })
      return dps
    }
    await expect(makeIssueInvoice(wired)(TENANT, 'd')).rejects.toBeInstanceOf(
      ValidationError,
    )
    expect(reserved).toEqual(['d'])
    expect(issuer.drafts).toHaveLength(0)
  })

  it('review focus: a new amount saved before the reservation numbers nothing', async () => {
    const { deps, wired, issuer } = await usdScenario(1205815)
    const reserve = deps.invoices.reserveDpsNumber.bind(deps.invoices)
    deps.invoices.reserveDpsNumber = async (tenantId, id, series, expected) => {
      const held = await deps.invoices.findById(tenantId, id)
      await deps.invoices.saveDraft({
        ...(held as Invoice),
        amount: Money.of(250000, 'USD'),
        brlAmountCents: null,
      })
      return reserve(tenantId, id, series, expected)
    }
    await expect(makeIssueInvoice(wired)(TENANT, 'd')).rejects.toBeInstanceOf(
      ConflictError,
    )
    expect((await deps.invoices.findById(TENANT, 'd'))?.dps).toBeNull()
    expect(issuer.drafts).toHaveLength(0)
  })

  it('review focus: a BRL draft moved to a foreign currency before the reservation numbers nothing', async () => {
    const { deps, wired, issuer } = await scenario({
      country: 'US',
      isExport: true,
    })
    const reserve = deps.invoices.reserveDpsNumber.bind(deps.invoices)
    deps.invoices.reserveDpsNumber = async (tenantId, id, series, expected) => {
      const held = await deps.invoices.findById(tenantId, id)
      await deps.invoices.saveDraft({
        ...(held as Invoice),
        amount: Money.of((held as Invoice).amount.cents, 'USD'),
      })
      return reserve(tenantId, id, series, expected)
    }
    await expect(makeIssueInvoice(wired)(TENANT, 'd')).rejects.toBeInstanceOf(
      ConflictError,
    )
    expect((await deps.invoices.findById(TENANT, 'd'))?.dps).toBeNull()
    expect(issuer.drafts).toHaveLength(0)
  })
})
