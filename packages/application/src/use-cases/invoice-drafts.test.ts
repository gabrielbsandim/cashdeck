import { describe, expect, it } from 'vitest'
import { Money, ValidationError } from '@cashdeck/domain'
import {
  createInvoiceDraftSchema,
  invoiceDetailViewSchema,
  updateInvoiceDraftSchema,
} from '@/dtos/invoices'
import { NotFoundError } from '@/errors/errors'
import {
  account,
  fullDeps,
  invoice,
  transaction,
} from '@/testing/deps.test-helpers'
import { FakeInvoiceIssuer } from '@/testing/providers'
import { TENANT } from '@/testing/scenario.test-helpers'
import { makeInvoiceDrafts } from '@/use-cases/invoice-drafts'
import { ISSUER_COLLECTION, makeIssueInvoice } from '@/use-cases/invoices'
import { makePayroll } from '@/use-cases/payroll'

async function setup() {
  const deps = fullDeps()
  await deps.invoices.saveClient({
    id: 'client',
    tenantId: TENANT,
    entityId: 'pj',
    name: 'Client Example',
    taxId: '11222333000181',
    country: 'BR',
    address: null,
  })
  await deps.invoices.save(
    invoice({ id: 'draft', status: 'DRAFT', templateId: 'template' }),
  )
  return { deps, drafts: makeInvoiceDrafts(deps) }
}

describe('invoice drafts', () => {
  it('reads an invoice with its client and service', async () => {
    const { drafts } = await setup()
    expect(await drafts.get(TENANT, 'draft')).toMatchObject({
      id: 'draft',
      client: 'Client Example',
      clientTaxId: '11222333000181',
      clientCountry: 'BR',
      description: 'Software development',
      serviceCode: '01.01',
      status: 'DRAFT',
      recurring: true,
    })
  })

  it('edits a draft and keeps what the patch leaves out', async () => {
    const { deps, drafts } = await setup()
    const edited = await drafts.update(TENANT, 'draft', {
      description: 'Maintenance',
      amountCents: 250000,
      issueOn: '2026-10-05',
      competence: '2026-10',
    })
    expect(edited).toMatchObject({
      client: 'Client Example',
      description: 'Maintenance',
      serviceCode: '01.01',
      amount: { cents: 250000, currency: 'BRL' },
      issueOn: '2026-10-05',
      competence: '2026-10',
      isExport: false,
    })
    expect(await deps.invoices.findById(TENANT, 'draft')).toMatchObject({
      templateId: 'template',
      status: 'DRAFT',
    })
    expect(deps.audit.events.at(-1)).toMatchObject({
      action: 'invoice.update',
      actor: 'USER',
      subjectId: 'draft',
      details: {
        fields: ['description', 'amountCents', 'issueOn', 'competence'],
      },
    })
  })

  it('moves a draft to a foreign client as an export, dropping the old rate', async () => {
    const { deps, drafts } = await setup()
    await deps.invoices.save(
      invoice({
        id: 'usd',
        status: 'DRAFT',
        amount: Money.of(1000, 'USD'),
        fxRate: 5.4,
      }),
    )
    const kept = await drafts.update(TENANT, 'usd', { serviceCode: '01.06' })
    expect((await deps.invoices.findById(TENANT, 'usd'))?.fxRate).toBe(5.4)
    expect(kept.serviceCode).toBe('01.06')

    const moved = await drafts.update(TENANT, 'usd', {
      client: { name: 'Example Inc', country: 'US' },
      currency: 'EUR',
    })
    expect(moved).toMatchObject({
      client: 'Example Inc',
      clientCountry: 'US',
      clientTaxId: null,
      isExport: true,
      amount: { cents: 1000, currency: 'EUR' },
    })
    expect((await deps.invoices.findById(TENANT, 'usd'))?.fxRate).toBeNull()
  })

  it('keeps the client id of a draft whose client is gone', async () => {
    const { deps, drafts } = await setup()
    await deps.invoices.save(
      invoice({ id: 'orphan', status: 'DRAFT', clientId: 'gone' }),
    )
    const edited = await drafts.update(TENANT, 'orphan', { amountCents: 5 })
    expect(edited).toMatchObject({
      client: '',
      clientTaxId: null,
      clientCountry: 'BR',
      isExport: false,
    })
    expect((await deps.invoices.findById(TENANT, 'orphan'))?.clientId).toBe(
      'gone',
    )
  })

  it('refuses anything but a draft of the company', async () => {
    const { deps, drafts } = await setup()
    await deps.invoices.save(invoice({ id: 'issued' }))
    await deps.invoices.save(
      invoice({ id: 'other', status: 'DRAFT', entityId: 'pf' }),
    )
    await expect(
      drafts.update(TENANT, 'issued', { amountCents: 1 }),
    ).rejects.toBeInstanceOf(ValidationError)
    await expect(
      drafts.update(TENANT, 'other', { amountCents: 1 }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(drafts.get(TENANT, 'missing')).rejects.toBeInstanceOf(
      NotFoundError,
    )
  })

  it('validates a patch like the template form', () => {
    expect(updateInvoiceDraftSchema.safeParse({}).success).toBe(false)
    expect(updateInvoiceDraftSchema.safeParse({ amountCents: 0 }).success).toBe(
      false,
    )
    expect(
      updateInvoiceDraftSchema.safeParse({ currency: 'real' }).success,
    ).toBe(false)
    expect(
      updateInvoiceDraftSchema.safeParse({ issueOn: '2026-10-05' }).success,
    ).toBe(true)
  })
})

describe('the BRL total of a foreign currency draft', () => {
  async function withUsd(brlAmountCents: number | null = null) {
    const ctx = await setup()
    await ctx.deps.invoices.save(
      invoice({
        id: 'usd',
        status: 'DRAFT',
        amount: Money.of(239900, 'USD'),
        isExport: true,
        brlAmountCents,
      }),
    )
    const stored = async () =>
      (await ctx.deps.invoices.findById(TENANT, 'usd'))?.brlAmountCents
    return { ...ctx, stored }
  }

  it('criterion 1: a patch with the BRL total stores it and the view returns it', async () => {
    const { drafts, stored } = await withUsd()
    const edited = await drafts.update(TENANT, 'usd', {
      brlAmountCents: 1205815,
    })
    expect(edited.brlAmountCents).toBe(1205815)
    expect(await stored()).toBe(1205815)
    expect((await drafts.get(TENANT, 'usd')).brlAmountCents).toBe(1205815)
  })

  it('criterion 1: the detail view schema keeps the BRL total, null or typed', async () => {
    const { drafts } = await withUsd(1205815)
    const typed = await drafts.get(TENANT, 'usd')
    expect(invoiceDetailViewSchema.parse(typed).brlAmountCents).toBe(1205815)
    const domestic = await drafts.get(TENANT, 'draft')
    expect(invoiceDetailViewSchema.parse(domestic).brlAmountCents).toBeNull()
  })

  it('criterion 1: the patch schema accepts a positive integer BRL total only', () => {
    const parse = (brlAmountCents: number) =>
      updateInvoiceDraftSchema.safeParse({ brlAmountCents }).success
    expect(parse(1205815)).toBe(true)
    expect(parse(0)).toBe(false)
    expect(parse(10.5)).toBe(false)
  })

  it('criterion 3: a new amount without a new BRL total clears it', async () => {
    const { drafts, stored } = await withUsd(1205815)
    const edited = await drafts.update(TENANT, 'usd', { amountCents: 250000 })
    expect(edited.brlAmountCents).toBeNull()
    expect(await stored()).toBeNull()
  })

  it('criterion 3: a new currency without a new BRL total clears it', async () => {
    const { drafts, stored } = await withUsd(1205815)
    const edited = await drafts.update(TENANT, 'usd', { currency: 'EUR' })
    expect(edited.brlAmountCents).toBeNull()
    expect(await stored()).toBeNull()
  })

  it('criterion 3: an amount and a BRL total in one patch keeps the new total', async () => {
    const { drafts, stored } = await withUsd(1205815)
    await drafts.update(TENANT, 'usd', {
      amountCents: 250000,
      brlAmountCents: 1300000,
    })
    expect(await stored()).toBe(1300000)
  })

  it('criterion 3 boundary: the same amount or the same currency keeps the total', async () => {
    const { drafts, stored } = await withUsd(1205815)
    await drafts.update(TENANT, 'usd', { amountCents: 239900 })
    expect(await stored()).toBe(1205815)
    await drafts.update(TENANT, 'usd', { currency: 'USD' })
    expect(await stored()).toBe(1205815)
    await drafts.update(TENANT, 'usd', { description: 'Maintenance' })
    expect(await stored()).toBe(1205815)
  })

  it('criterion 4: a BRL total on a BRL draft is refused and nothing is saved', async () => {
    const { deps, drafts } = await setup()
    await expect(
      drafts.update(TENANT, 'draft', { brlAmountCents: 500000 }),
    ).rejects.toBeInstanceOf(ValidationError)
    expect(
      (await deps.invoices.findById(TENANT, 'draft'))?.brlAmountCents,
    ).toBeNull()
  })

  it('criterion 4: moving a draft to BRL together with a BRL total is refused', async () => {
    const { drafts, stored } = await withUsd(1205815)
    await expect(
      drafts.update(TENANT, 'usd', {
        currency: 'BRL',
        brlAmountCents: 1205815,
      }),
    ).rejects.toBeInstanceOf(ValidationError)
    expect(await stored()).toBe(1205815)
  })

  it('criterion 4: moving a draft to BRL alone drops the total', async () => {
    const { drafts, stored } = await withUsd(1205815)
    await drafts.update(TENANT, 'usd', { currency: 'BRL' })
    expect(await stored()).toBeNull()
  })
})

describe('the address of the client of a draft', () => {
  const ADDRESS = {
    street: 'Main St',
    number: '100',
    complement: null,
    district: 'Downtown',
    city: 'Springfield',
    state: 'IL',
    postalCode: '62701',
  }

  async function withForeignClient() {
    const ctx = await setup()
    await ctx.deps.invoices.save(
      invoice({ id: 'usd', status: 'DRAFT', clientId: 'client' }),
    )
    const edited = await ctx.drafts.update(TENANT, 'usd', {
      client: { name: 'Acme Inc', country: 'US', address: ADDRESS },
    })
    return { ...ctx, edited }
  }

  it('criterion 5: a draft with no address shows null', async () => {
    const { drafts } = await setup()
    expect((await drafts.get(TENANT, 'draft')).clientAddress).toBeNull()
  })

  it('criterion 5: the patch stores the address and the views return it', async () => {
    const { deps, drafts, edited } = await withForeignClient()
    expect(edited.clientAddress).toEqual(ADDRESS)
    expect((await drafts.get(TENANT, 'usd')).clientAddress).toEqual(ADDRESS)
    const stored = await deps.invoices.findById(TENANT, 'usd')
    expect(
      (await deps.invoices.findClient(TENANT, stored?.clientId ?? ''))?.address,
    ).toEqual(ADDRESS)
  })

  it('criterion 5: a patch of other fields keeps the address', async () => {
    const { drafts } = await withForeignClient()
    const edited = await drafts.update(TENANT, 'usd', { amountCents: 5 })
    expect(edited.clientAddress).toEqual(ADDRESS)
  })

  it('criterion 5: a patch naming the client without an address keeps it', async () => {
    const { drafts } = await withForeignClient()
    const edited = await drafts.update(TENANT, 'usd', {
      client: { name: 'Acme Inc' },
    })
    expect(edited.clientAddress).toEqual(ADDRESS)
  })

  it('criterion 5: a null address clears it', async () => {
    const { drafts } = await withForeignClient()
    const edited = await drafts.update(TENANT, 'usd', {
      client: { name: 'Acme Inc', address: null },
    })
    expect(edited.clientAddress).toBeNull()
    expect((await drafts.get(TENANT, 'usd')).clientAddress).toBeNull()
  })

  it('criterion 5: the detail view schema keeps the address, null or set', async () => {
    const { drafts } = await withForeignClient()
    const set = invoiceDetailViewSchema.parse(await drafts.get(TENANT, 'usd'))
    expect(set.clientAddress).toEqual(ADDRESS)
    const none = invoiceDetailViewSchema.parse(
      await drafts.get(TENANT, 'draft'),
    )
    expect(none.clientAddress).toBeNull()
  })

  it('criterion 5: the patch schema trims the address and refuses a blank field', () => {
    const parse = (address: object) =>
      updateInvoiceDraftSchema.safeParse({
        client: { name: 'Acme Inc', address },
      })
    expect(
      parse({ ...ADDRESS, city: ' Springfield ' }).data?.client?.address,
    ).toEqual(ADDRESS)
    expect(parse({ ...ADDRESS, city: '   ' }).success).toBe(false)
  })
})

describe('a one-off draft created without a template', () => {
  const ADDRESS = {
    street: 'Main St',
    number: '100',
    complement: null,
    district: 'Downtown',
    city: 'Springfield',
    state: 'IL',
    postalCode: '62701',
  }

  const input = (overrides: Record<string, unknown> = {}) => ({
    client: { name: 'Acme Inc', country: 'US', address: ADDRESS },
    description: 'Consulting',
    serviceCode: '01.01',
    amountCents: 239900,
    currency: 'USD',
    brlAmountCents: 1205815,
    competence: '2026-10',
    issueOn: '2026-10-08',
    ...overrides,
  })

  type Created = Awaited<
    ReturnType<ReturnType<typeof makeInvoiceDrafts>['get']>
  >

  const create = (
    drafts: ReturnType<typeof makeInvoiceDrafts>,
    body: object,
    tenantId = TENANT,
  ) =>
    (
      drafts as unknown as {
        create: (tenantId: string, body: object) => Promise<Created>
      }
    ).create(tenantId, body)

  async function completeProfile(deps: ReturnType<typeof fullDeps>) {
    await deps.documents.put(TENANT, ISSUER_COLLECTION, 'pj', {
      kind: 'NATIONAL',
      city: 'Cidade Exemplo',
      municipalRegistration: '12345',
      serviceCode: '01.01',
      cityCode: '4205407',
      cTribNac: '010101',
      certificateName: null,
      certificateExpiresOn: null,
      certificateFingerprint: null,
    })
    await makePayroll(deps).declare(TENANT, { annex: 'III' })
  }

  it('criterion 1: a USD draft for a US client is a stored export with its BRL total and no template', async () => {
    const { deps, drafts } = await setup()
    const created = await create(drafts, input())
    expect(created).toMatchObject({
      client: 'Acme Inc',
      clientCountry: 'US',
      description: 'Consulting',
      serviceCode: '01.01',
      amount: { cents: 239900, currency: 'USD' },
      brlAmountCents: 1205815,
      status: 'DRAFT',
      isExport: true,
      recurring: false,
      competence: '2026-10',
      issueOn: '2026-10-08',
    })
    expect(invoiceDetailViewSchema.safeParse(created).success).toBe(true)
    expect(await deps.invoices.findById(TENANT, created.id)).toMatchObject({
      status: 'DRAFT',
      templateId: null,
      entityId: 'pj',
      isExport: true,
      brlAmountCents: 1205815,
    })
  })

  it('a refused export in BRL leaves the stored client as it was', async () => {
    const { deps, drafts } = await setup()
    const brl = { currency: 'BRL', brlAmountCents: undefined }
    await create(drafts, input({ ...brl, client: { name: 'Local Ltda' } }))
    const stored = () =>
      deps.invoices.findClientByName(TENANT, 'pj', 'Local Ltda')
    const before = await stored()
    await expect(
      create(
        drafts,
        input({ ...brl, client: { name: 'Local Ltda', country: 'US' } }),
      ),
    ).rejects.toThrow('foreign currency')
    expect(before?.country).toBe('BR')
    expect(await stored()).toEqual(before)
  })

  it('criterion 2: a BRL draft for a US client is refused', async () => {
    const { deps, drafts } = await setup()
    const before = await deps.invoices.all(TENANT, {})
    await expect(
      create(drafts, input({ currency: 'BRL', brlAmountCents: undefined })),
    ).rejects.toThrow('An export needs its foreign currency.')
    expect(await deps.invoices.all(TENANT, {})).toEqual(before)
  })

  it('criterion 2: a new client with no country is stored as BR and the draft is not an export', async () => {
    const { deps, drafts } = await setup()
    const created = await create(
      drafts,
      input({
        client: { name: 'Local Ltda' },
        currency: 'BRL',
        brlAmountCents: undefined,
      }),
    )
    expect(created).toMatchObject({ clientCountry: 'BR', isExport: false })
    expect(
      (await deps.invoices.findClientByName(TENANT, 'pj', 'Local Ltda'))
        ?.country,
    ).toBe('BR')
  })

  it('criterion 2 focus: a USD draft for a BR client is not an export', async () => {
    const { deps, drafts } = await setup()
    const created = await create(
      drafts,
      input({ client: { name: 'Client Example', country: 'BR' } }),
    )
    expect(created).toMatchObject({
      amount: { cents: 239900, currency: 'USD' },
      isExport: false,
    })
    expect((await deps.invoices.findById(TENANT, created.id))?.isExport).toBe(
      false,
    )
  })

  it('criterion 3: two creates for the same client name and month give two drafts and one client', async () => {
    const { deps, drafts } = await setup()
    const first = await create(drafts, input())
    const second = await create(drafts, input())
    expect(second.id).not.toBe(first.id)
    const firstStored = await deps.invoices.findById(TENANT, first.id)
    const secondStored = await deps.invoices.findById(TENANT, second.id)
    expect(firstStored?.clientId).toBe(secondStored?.clientId)
    expect(
      (await deps.invoices.findClientByName(TENANT, 'pj', 'Acme Inc'))?.id,
    ).toBe(firstStored?.clientId)
    const month = await deps.invoices.all(TENANT, {
      entityId: 'pj',
      competenceFrom: '2026-10',
      competenceTo: '2026-10',
    })
    expect(month.filter(row => row.status === 'DRAFT')).toHaveLength(2)
  })

  it('criterion 3 focus: a name that differs in case or spacing is another client', async () => {
    const { deps, drafts } = await setup()
    const first = await create(drafts, input())
    const second = await create(
      drafts,
      input({ client: { name: 'acme inc', country: 'US' } }),
    )
    expect(
      (await deps.invoices.findById(TENANT, second.id))?.clientId,
    ).not.toBe((await deps.invoices.findById(TENANT, first.id))?.clientId)
  })

  it('criterion 4: an existing client keeps its tax id and address when the body omits them', async () => {
    const { deps, drafts } = await setup()
    await deps.invoices.saveClient({
      id: 'acme',
      tenantId: TENANT,
      entityId: 'pj',
      name: 'Acme Inc',
      taxId: '11222333000181',
      country: 'US',
      address: ADDRESS,
    })
    const created = await create(
      drafts,
      input({ client: { name: 'Acme Inc' } }),
    )
    expect(created).toMatchObject({
      clientTaxId: '11222333000181',
      clientCountry: 'US',
      clientAddress: ADDRESS,
      isExport: true,
    })
    expect((await deps.invoices.findById(TENANT, created.id))?.clientId).toBe(
      'acme',
    )
    expect(await deps.invoices.findClient(TENANT, 'acme')).toMatchObject({
      taxId: '11222333000181',
      address: ADDRESS,
    })
  })

  it('criterion 5: a BRL draft with a BRL total is a validation error and nothing is stored', async () => {
    const { deps, drafts } = await setup()
    const before = await deps.invoices.all(TENANT, {})
    await expect(
      create(drafts, input({ currency: 'BRL', brlAmountCents: 500000 })),
    ).rejects.toBeInstanceOf(ValidationError)
    expect(await deps.invoices.all(TENANT, {})).toHaveLength(before.length)
    expect(
      deps.audit.events.filter(event => event.action === 'invoice.create'),
    ).toHaveLength(0)
  })

  it('criterion 5: the create schema takes a positive integer BRL total, or none', () => {
    const parse = (overrides: Record<string, unknown>) =>
      createInvoiceDraftSchema.safeParse(input(overrides)).success
    expect(parse({})).toBe(true)
    expect(parse({ brlAmountCents: undefined })).toBe(true)
    expect(parse({ brlAmountCents: 0 })).toBe(false)
    expect(parse({ brlAmountCents: 10.5 })).toBe(false)
  })

  it('criterion 5: the create schema needs every field of a draft and a valid month and date', () => {
    const parse = (overrides: Record<string, unknown>) =>
      createInvoiceDraftSchema.safeParse(input(overrides)).success
    expect(parse({ competence: '2026-1' })).toBe(false)
    expect(parse({ issueOn: '08/10/2026' })).toBe(false)
    expect(parse({ amountCents: 0 })).toBe(false)
    expect(parse({ currency: 'dollar' })).toBe(false)
    expect(parse({ description: '   ' })).toBe(false)
    expect(parse({ client: undefined })).toBe(false)
    expect(parse({ issueOn: undefined })).toBe(false)
    expect(parse({ competence: undefined })).toBe(false)
  })

  it('criterion 6: a tenant without a company entity gets the same error as requireEntity', async () => {
    const { deps, drafts } = await setup()
    await expect(
      create(drafts, input(), 'tenant-without-company'),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect(await deps.invoices.all('tenant-without-company', {})).toHaveLength(
      0,
    )
  })

  it('criterion 7: each create writes one invoice.create audit event by the user', async () => {
    const { deps, drafts } = await setup()
    const first = await create(drafts, input())
    const events = () =>
      deps.audit.events.filter(event => event.action === 'invoice.create')
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({
      tenantId: TENANT,
      actor: 'USER',
      result: 'DRAFT',
      subjectId: first.id,
    })
    const second = await create(drafts, input())
    expect(events()).toHaveLength(2)
    expect(events()[1]).toMatchObject({ subjectId: second.id, result: 'DRAFT' })
  })

  it('criterion 8: a USD draft without its BRL total is refused by issueInvoice', async () => {
    const { deps, drafts } = await setup()
    const created = await create(drafts, input({ brlAmountCents: undefined }))
    expect(created.brlAmountCents).toBeNull()
    await expect(
      makeIssueInvoice(deps)(TENANT, created.id),
    ).rejects.toBeInstanceOf(ValidationError)
    expect(deps.issuer.drafts).toHaveLength(0)
  })

  it('criterion 8: a USD draft with its BRL total reaches the issuer as an export with the client address', async () => {
    const { deps, drafts } = await setup()
    const created = await create(drafts, input())
    await makeIssueInvoice(deps)(TENANT, created.id)
    expect(deps.issuer.drafts).toHaveLength(1)
    expect(deps.issuer.drafts[0]).toMatchObject({
      clientName: 'Acme Inc',
      clientCountry: 'US',
      clientAddress: ADDRESS,
      export: true,
      currency: 'USD',
      amountCents: 239900,
      brlAmountCents: 1205815,
      competence: '2026-10',
      serviceCode: '01.01',
    })
  })

  it('focus: a foreign client with neither tax id nor address is created, and the DPS issue refuses it', async () => {
    const issuer = new FakeInvoiceIssuer('DPS')
    const deps = { ...fullDeps(), issuer }
    await completeProfile(deps)
    const created = await create(
      makeInvoiceDrafts(deps),
      input({ client: { name: 'Bare Corp', country: 'US' } }),
    )
    expect(created).toMatchObject({
      status: 'DRAFT',
      isExport: true,
      clientTaxId: null,
      clientAddress: null,
    })
    await expect(makeIssueInvoice(deps)(TENANT, created.id)).rejects.toThrow(
      'needs the client address',
    )
    expect(issuer.drafts).toHaveLength(0)
  })
})

describe('a draft that bills a receipt', () => {
  const input = (receiptId: string, overrides: object = {}) =>
    createInvoiceDraftSchema.parse({
      client: { name: 'Example Inc', country: 'US' },
      description: 'Software development',
      serviceCode: '01.01',
      amountCents: 239900,
      currency: 'USD',
      brlAmountCents: 1344432,
      competence: '2026-09',
      issueOn: '2026-10-01',
      receiptId,
      ...overrides,
    })

  async function received(overrides: object = {}) {
    const { deps, drafts } = await setup()
    await deps.accounts.save(account({ id: 'op' }))
    await deps.accounts.save(account({ id: 'home', entityId: 'pf' }))
    await deps.transactions.save(
      transaction({
        id: 'r1',
        accountId: 'op',
        amount: Money.of(1344432),
        ...overrides,
      }),
    )
    const before = (await deps.invoices.all(TENANT, {})).length
    const drafted = async () =>
      (await deps.invoices.all(TENANT, {})).length - before
    return { deps, drafts, drafted }
  }

  it('links the receipt to the draft', async () => {
    const { deps, drafts } = await received()
    const created = await drafts.create(TENANT, input('r1'))
    expect((await deps.transactions.findById(TENANT, 'r1'))?.invoiceId).toBe(
      created.id,
    )
    expect(deps.audit.events.at(-1)?.details).toMatchObject({
      receiptId: 'r1',
    })
  })

  it('refuses a second draft for the same receipt', async () => {
    const { drafts, drafted } = await received()
    await drafts.create(TENANT, input('r1'))
    await expect(drafts.create(TENANT, input('r1'))).rejects.toThrow(
      'already has an invoice',
    )
    expect(await drafted()).toBe(1)
  })

  it.each([
    ['an expense', { amount: Money.of(-100) }, 'Only a company income'],
    ['a personal income', { accountId: 'home' }, 'Only a company income'],
    ['a transfer', { transferGroupId: 'pix:1' }, 'transfer'],
  ])('refuses %s and creates nothing', async (_, overrides, message) => {
    const { drafts, drafted } = await received(overrides)
    await expect(drafts.create(TENANT, input('r1'))).rejects.toThrow(message)
    expect(await drafted()).toBe(0)
  })

  it('refuses an export in BRL and leaves the receipt unbilled', async () => {
    const { deps, drafts, drafted } = await received()
    const brl = { currency: 'BRL', brlAmountCents: undefined }
    await expect(drafts.create(TENANT, input('r1', brl))).rejects.toThrow(
      'foreign currency',
    )
    expect(await drafted()).toBe(0)
    expect(
      (await deps.transactions.findById(TENANT, 'r1'))?.invoiceId,
    ).toBeNull()
  })
})
