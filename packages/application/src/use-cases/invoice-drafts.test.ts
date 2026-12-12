import { describe, expect, it } from 'vitest'
import { Money, ValidationError } from '@cashdeck/domain'
import {
  invoiceDetailViewSchema,
  updateInvoiceDraftSchema,
} from '@/dtos/invoices'
import { NotFoundError } from '@/errors/errors'
import { fullDeps, invoice } from '@/testing/deps.test-helpers'
import { TENANT } from '@/testing/scenario.test-helpers'
import { makeInvoiceDrafts } from '@/use-cases/invoice-drafts'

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
