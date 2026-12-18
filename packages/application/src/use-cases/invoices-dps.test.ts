import { describe, expect, it, vi } from 'vitest'
import { Money, ValidationError } from '@cashdeck/domain'
import { type InvoiceDraft, type IssuedInvoice } from '@/ports/providers'
import { type ClientAddress, type InvoiceClient } from '@/ports/records'
import {
  account,
  fullDeps,
  invoice,
  transaction,
} from '@/testing/deps.test-helpers'
import { TENANT } from '@/testing/scenario.test-helpers'
import { makeInvoiceDrafts } from '@/use-cases/invoice-drafts'
import {
  ISSUER_COLLECTION,
  makeInvoiceReceipt,
  makeIssueInvoice,
} from '@/use-cases/invoices'
import { makePayroll } from '@/use-cases/payroll'

const EXPECTED = {
  serviceCode: '01.01',
  competence: '2026-09',
  isExport: false,
  currency: 'BRL',
  brlAmountCents: null,
}

const client: InvoiceClient = {
  id: 'client',
  tenantId: TENANT,
  entityId: 'pj',
  name: 'Client Example',
  taxId: '11222333000181',
  country: 'BR',
  address: null,
}

const US_ADDRESS: ClientAddress = {
  street: 'Main St',
  number: '100',
  complement: null,
  district: 'Downtown',
  city: 'Springfield',
  state: 'IL',
  postalCode: '62701',
}

type Seen = { draft: InvoiceDraft; storedDps: unknown }

function scriptedIssuer(
  deps: ReturnType<typeof fullDeps>,
  numbering: 'DPS' | 'ISSUER',
) {
  const seen: Seen[] = []
  const state = { fail: false }
  const issuer = {
    id: 'scripted',
    numbering,
    async check() {
      return { ok: true, message: null }
    },
    async issue(draft: InvoiceDraft, key: string): Promise<IssuedInvoice> {
      const id = key.replace('invoice:', '')
      const stored = await deps.invoices.findById(TENANT, id)
      seen.push({ draft, storedDps: stored?.dps })
      if (state.fail) {
        throw new Error('sefin unavailable')
      }
      return {
        externalId: key,
        number: String(seen.length),
        status: 'ISSUED',
        pdfUrl: null,
        xmlUrl: null,
      }
    },
  }
  return { issuer, seen, state, deps: { ...deps, issuer: issuer as never } }
}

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

async function draftsIn(deps: ReturnType<typeof fullDeps>, ...ids: string[]) {
  await completeProfile(deps)
  await deps.invoices.saveClient(client)
  for (const id of ids) {
    await deps.invoices.save(invoice({ id, status: 'DRAFT' }))
  }
}

describe('issuing with a DPS issuer', () => {
  it('sends the reservation and has it stored before the issuer runs', async () => {
    const base = fullDeps()
    await draftsIn(base, 'd')
    const { deps, seen } = scriptedIssuer(base, 'DPS')
    const issued = await makeIssueInvoice(deps)(TENANT, 'd')
    expect(seen).toHaveLength(1)
    expect(seen[0]?.draft.dps).toEqual({ series: '1', number: 1 })
    expect(seen[0]?.storedDps).toEqual({ series: '1', number: 1 })
    expect(issued.dps).toEqual({ series: '1', number: 1 })
    expect((await base.invoices.findById(TENANT, 'd'))?.dps).toEqual({
      series: '1',
      number: 1,
    })
  })

  it('gives each invoice its own consecutive number', async () => {
    const base = fullDeps()
    await draftsIn(base, 'a', 'b')
    const { deps, seen } = scriptedIssuer(base, 'DPS')
    const issue = makeIssueInvoice(deps)
    await issue(TENANT, 'a')
    await issue(TENANT, 'b')
    expect(seen.map(s => s.draft.dps?.number)).toEqual([1, 2])
  })

  it('keeps the number on the draft when the issuer throws and resends it', async () => {
    const base = fullDeps()
    await draftsIn(base, 'a', 'b')
    const { deps, seen, state } = scriptedIssuer(base, 'DPS')
    const issue = makeIssueInvoice(deps)
    state.fail = true
    await expect(issue(TENANT, 'a')).rejects.toThrow('sefin unavailable')
    const kept = await base.invoices.findById(TENANT, 'a')
    expect(kept).toMatchObject({
      status: 'DRAFT',
      dps: { series: '1', number: 1 },
    })
    state.fail = false
    await issue(TENANT, 'a')
    await issue(TENANT, 'b')
    expect(seen.map(s => s.draft.dps?.number)).toEqual([1, 1, 2])
  })

  it('sends one number when the same draft is approved twice at once', async () => {
    const base = fullDeps()
    await draftsIn(base, 'a')
    const { deps, seen } = scriptedIssuer(base, 'DPS')
    const issue = makeIssueInvoice(deps)
    await Promise.allSettled([issue(TENANT, 'a'), issue(TENANT, 'a')])
    expect(new Set(seen.map(s => s.draft.dps?.number))).toEqual(new Set([1]))
  })

  it('does not reserve for a draft that is not a draft any more', async () => {
    const base = fullDeps()
    await draftsIn(base)
    await base.invoices.save(invoice({ id: 'done' }))
    const { deps, seen } = scriptedIssuer(base, 'DPS')
    await expect(makeIssueInvoice(deps)(TENANT, 'done')).rejects.toThrow(
      ValidationError,
    )
    expect(seen).toHaveLength(0)
    await base.invoices.save(invoice({ id: 'next', status: 'DRAFT' }))
    expect(
      (await base.invoices.reserveDpsNumber(TENANT, 'next', '1', EXPECTED))
        ?.number,
    ).toBe(1)
  })
})

describe('criterion 6: new work goes to the selected issuer, not to the map', () => {
  function withMap(base: ReturnType<typeof fullDeps>) {
    const scripted = scriptedIssuer(base, 'DPS')
    const other = { calls: 0 }
    const notaas = {
      id: 'notaas',
      numbering: 'ISSUER' as const,
      async check() {
        other.calls += 1
        return { ok: true, message: null }
      },
      async issue(): Promise<IssuedInvoice> {
        other.calls += 1
        throw new Error('notaas must not issue')
      },
    }
    const deps = {
      ...scripted.deps,
      issuers: new Map([['notaas', notaas as never]]),
    }
    return { ...scripted, deps, other }
  }

  it('issues through deps.issuer, numbers it as DPS and records its id', async () => {
    const base = fullDeps()
    await draftsIn(base)
    await base.invoices.save(
      invoice({ id: 'd', status: 'DRAFT', issuer: 'notaas' }),
    )
    const { deps, seen, other } = withMap(base)
    const issued = await makeIssueInvoice(deps)(TENANT, 'd')
    expect(seen).toHaveLength(1)
    expect(seen[0]?.draft.dps).toEqual({ series: '1', number: 1 })
    expect(issued.issuer).toBe('scripted')
    expect(other.calls).toBe(0)
  })
})

describe('issuing with an issuer that numbers by itself', () => {
  it('refuses a draft that already holds a DPS number', async () => {
    const base = fullDeps()
    await draftsIn(base, 'd')
    const reserved = await base.invoices.reserveDpsNumber(
      TENANT,
      'd',
      '1',
      EXPECTED,
    )
    const { deps, seen } = scriptedIssuer(base, 'ISSUER')
    await expect(makeIssueInvoice(deps)(TENANT, 'd')).rejects.toThrow(
      ValidationError,
    )
    expect(seen).toHaveLength(0)
    expect((await base.invoices.findById(TENANT, 'd'))?.dps).toEqual(reserved)
  })

  it('reserves nothing and sends a null dps', async () => {
    const base = fullDeps()
    await draftsIn(base, 'a', 'b')
    const { deps, seen } = scriptedIssuer(base, 'ISSUER')
    const issued = await makeIssueInvoice(deps)(TENANT, 'a')
    expect(seen[0]?.draft.dps ?? null).toBeNull()
    expect(seen[0]?.storedDps ?? null).toBeNull()
    expect(issued.dps).toBeNull()
    expect(
      (await base.invoices.reserveDpsNumber(TENANT, 'b', '1', EXPECTED))
        ?.number,
    ).toBe(1)
  })
})

describe('editing a draft with a DPS reservation', () => {
  it('refuses the edit with a validation error and leaves the draft alone', async () => {
    const deps = fullDeps()
    await draftsIn(deps, 'a')
    await deps.invoices.reserveDpsNumber(TENANT, 'a', '1', EXPECTED)
    const drafts = makeInvoiceDrafts(deps)
    await expect(
      drafts.update(TENANT, 'a', { amountCents: 5 }),
    ).rejects.toBeInstanceOf(ValidationError)
    expect(await deps.invoices.findById(TENANT, 'a')).toMatchObject({
      amount: { cents: 100000 },
      dps: { series: '1', number: 1 },
    })
  })

  it('refuses an edit that read the draft before an approve reserved its number', async () => {
    const base = fullDeps()
    await draftsIn(base, 'a')
    const { deps, seen, state } = scriptedIssuer(base, 'DPS')
    const findClient = base.invoices.findClient.bind(base.invoices)
    const held: { release?: () => void } = {}
    let entered: () => void = () => undefined
    const reached = new Promise<void>(resolve => {
      entered = resolve
    })
    base.invoices.findClient = async (tenantId, id) => {
      await new Promise<void>(resolve => {
        held.release = resolve
        entered()
      })
      return findClient(tenantId, id)
    }
    const edit = makeInvoiceDrafts(base).update(TENANT, 'a', {
      amountCents: 5,
    })
    await reached
    base.invoices.findClient = findClient
    state.fail = true
    await expect(makeIssueInvoice(deps)(TENANT, 'a')).rejects.toThrow(
      'sefin unavailable',
    )
    expect(held.release).toBeDefined()
    held.release?.()
    await expect(edit).rejects.toBeInstanceOf(ValidationError)
    state.fail = false
    await makeIssueInvoice(deps)(TENANT, 'a')
    expect(seen.map(s => [s.draft.dps?.number, s.draft.amountCents])).toEqual([
      [1, 100000],
      [1, 100000],
    ])
  })

  it('still edits a draft that has no reservation', async () => {
    const deps = fullDeps()
    await draftsIn(deps, 'a', 'b')
    await deps.invoices.reserveDpsNumber(TENANT, 'b', '1', EXPECTED)
    const edited = await makeInvoiceDrafts(deps).update(TENANT, 'a', {
      amountCents: 5,
    })
    expect(edited.amount.cents).toBe(5)
  })
})

describe('invoicing an income through a DPS issuer', () => {
  async function receiptSetup() {
    const base = fullDeps()
    await base.accounts.save(account({ id: 'op' }))
    await base.transactions.save(
      transaction({
        id: 'r1',
        accountId: 'op',
        amount: Money.of(5000),
        description: 'Client Example',
      }),
    )
    await base.invoices.saveClient(client)
    await completeProfile(base)
    return { base, ...scriptedIssuer(base, 'DPS') }
  }

  it('links the receipt to its draft before issuing, so a failure keeps the link', async () => {
    const { base, deps, state, seen } = await receiptSetup()
    state.fail = true
    await expect(makeInvoiceReceipt(deps)(TENANT, 'r1')).rejects.toThrow(
      'sefin unavailable',
    )
    const linked = (await base.transactions.findById(TENANT, 'r1'))?.invoiceId
    expect(linked).toEqual(expect.any(String))
    const draft = await base.invoices.findById(TENANT, linked ?? '')
    expect(draft).toMatchObject({
      status: 'DRAFT',
      dps: { series: '1', number: 1 },
    })
    expect(seen).toHaveLength(1)
  })

  it('retries by approving the linked draft under the same number', async () => {
    const { base, deps, state, seen } = await receiptSetup()
    state.fail = true
    const receipt = makeInvoiceReceipt(deps)
    await expect(receipt(TENANT, 'r1')).rejects.toThrow('sefin unavailable')
    await expect(receipt(TENANT, 'r1')).rejects.toThrow(
      'already has an invoice',
    )
    const draftId =
      (await base.transactions.findById(TENANT, 'r1'))?.invoiceId ?? ''
    state.fail = false
    const issued = await makeIssueInvoice(deps)(TENANT, draftId)
    expect(issued.status).toBe('ISSUED')
    expect(seen.map(s => s.draft.dps?.number)).toEqual([1, 1])
    expect(await base.invoices.all(TENANT, {})).toHaveLength(1)
  })

  it('links the receipt on the happy path too', async () => {
    const { base, deps } = await receiptSetup()
    const issued = await makeInvoiceReceipt(deps)(TENANT, 'r1')
    expect((await base.transactions.findById(TENANT, 'r1'))?.invoiceId).toBe(
      issued.id,
    )
    expect(issued.dps).toEqual({ series: '1', number: 1 })
  })
})

describe('an export to a client without a NIF', () => {
  const foreign: InvoiceClient = {
    ...client,
    name: 'Acme Inc',
    taxId: null,
    country: 'US',
  }

  async function exportSetup(clientRow: InvoiceClient) {
    const base = fullDeps()
    await completeProfile(base)
    await base.invoices.saveClient(clientRow)
    await base.invoices.save(
      invoice({
        id: 'd',
        status: 'DRAFT',
        amount: Money.of(239900, 'USD'),
        brlAmountCents: 1205815,
        isExport: true,
      }),
    )
    const reserve = vi.spyOn(base.invoices, 'reserveDpsNumber')
    return { base, reserve, ...scriptedIssuer(base, 'DPS') }
  }

  it('criterion 4: refuses before a number is reserved when it has no address', async () => {
    const { base, deps, reserve, seen } = await exportSetup({
      ...foreign,
      address: null,
    })
    await expect(makeIssueInvoice(deps)(TENANT, 'd')).rejects.toBeInstanceOf(
      ValidationError,
    )
    expect(reserve).not.toHaveBeenCalled()
    expect(seen).toHaveLength(0)
    expect((await base.invoices.findById(TENANT, 'd'))?.dps ?? null).toBeNull()
  })

  it('criterion 4: sends the stored address to the issuer', async () => {
    const { deps, seen } = await exportSetup({
      ...foreign,
      address: US_ADDRESS,
    })
    await makeIssueInvoice(deps)(TENANT, 'd')
    expect(seen).toHaveLength(1)
    expect(seen[0]?.draft.clientAddress).toEqual(US_ADDRESS)
    expect(seen[0]?.draft.clientTaxId).toBeNull()
  })

  it('criterion 4: a NIF without an address is still numbered and sent', async () => {
    const { deps, reserve, seen } = await exportSetup({
      ...foreign,
      taxId: 'NIF-123456789',
      address: null,
    })
    await makeIssueInvoice(deps)(TENANT, 'd')
    expect(reserve).toHaveBeenCalledTimes(1)
    expect(seen[0]?.draft.clientAddress ?? null).toBeNull()
    expect(seen[0]?.draft.clientTaxId).toBe('NIF-123456789')
  })

  it('criterion 4: a blank tax id counts as no NIF', async () => {
    const { deps, reserve } = await exportSetup({
      ...foreign,
      taxId: '  ',
      address: null,
    })
    await expect(makeIssueInvoice(deps)(TENANT, 'd')).rejects.toBeInstanceOf(
      ValidationError,
    )
    expect(reserve).not.toHaveBeenCalled()
  })

  it('criterion 4: an issuer that numbers by itself is not refused for the address', async () => {
    const base = fullDeps()
    await completeProfile(base)
    await base.invoices.saveClient({ ...foreign, address: null })
    await base.invoices.save(
      invoice({
        id: 'd',
        status: 'DRAFT',
        amount: Money.of(239900, 'USD'),
        brlAmountCents: 1205815,
        isExport: true,
      }),
    )
    const { deps, seen } = scriptedIssuer(base, 'ISSUER')
    await makeIssueInvoice(deps)(TENANT, 'd')
    expect(seen).toHaveLength(1)
  })

  it('review: a client cleared during the reservation reaches the issuer as it is then', async () => {
    const { base, deps, seen } = await exportSetup({
      ...foreign,
      address: US_ADDRESS,
    })
    const reserve = base.invoices.reserveDpsNumber.bind(base.invoices)
    base.invoices.reserveDpsNumber = async (...args) => {
      await base.invoices.saveClient({ ...foreign, address: null })
      return reserve(...args)
    }
    await makeIssueInvoice(deps)(TENANT, 'd')
    expect(seen[0]?.draft.clientAddress).toBeNull()
  })

  it('review: a held number stays held when the retry finds the address gone', async () => {
    const { base, deps, seen, state } = await exportSetup({
      ...foreign,
      address: US_ADDRESS,
    })
    state.fail = true
    await expect(makeIssueInvoice(deps)(TENANT, 'd')).rejects.toThrow(
      'sefin unavailable',
    )
    await base.invoices.saveClient({ ...foreign, address: null })
    state.fail = false
    await expect(makeIssueInvoice(deps)(TENANT, 'd')).rejects.toBeInstanceOf(
      ValidationError,
    )
    expect(seen).toHaveLength(1)
    expect((await base.invoices.findById(TENANT, 'd'))?.dps).toEqual({
      series: '1',
      number: 1,
    })
  })
})
