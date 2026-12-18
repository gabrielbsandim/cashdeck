import { describe, expect, it, vi } from 'vitest'
import { createFinancialEntity, Money, ValidationError } from '@cashdeck/domain'
import { NotFoundError, ProviderError } from '@/errors/errors'
import {
  account,
  base64,
  fullDeps,
  invoice,
  transaction,
} from '@/testing/deps.test-helpers'
import { TENANT } from '@/testing/scenario.test-helpers'
import {
  certificateStateOf,
  ISSUER_COLLECTION,
  makeInvoiceReceipt,
  makeIssueInvoice,
  makeIssuerSetup,
  makeListInvoiceClients,
  makeListInvoices,
  makeTestIssuer,
  makeUploadIssuerCertificate,
  serviceCodeOf,
} from '@/use-cases/invoices'
import { makePayroll } from '@/use-cases/payroll'
import { brlOf } from '@/use-cases/shared'

const SETUP = {
  kind: 'NATIONAL' as const,
  city: 'São Paulo',
  municipalRegistration: '12345',
  serviceCode: '01.01',
}

const client = {
  id: 'client',
  tenantId: TENANT,
  entityId: 'pj',
  name: 'Client Inc',
  taxId: null,
  country: 'US',
  address: null,
}

describe('issuer setup', () => {
  it('reads nothing, then saves and keeps the certificate facts', async () => {
    const deps = fullDeps()
    const setup = makeIssuerSetup(deps)
    expect(await setup.get(TENANT)).toBeNull()
    const saved = await setup.save(TENANT, SETUP)
    expect(saved).toMatchObject({
      certificateState: null,
      serviceCode: { code: '01.01' },
    })
    const upload = makeUploadIssuerCertificate(deps)
    const withCert = await upload(TENANT, {
      fileName: 'company.pem',
      mimeType: 'application/x-pem-file',
      base64: base64('cert'),
      password: 'secret',
      expiresOn: '2027-01-01',
    })
    expect(withCert).toMatchObject({
      certificateName: 'company.pem',
      certificateExpiresOn: '2027-03-02',
    })
    expect(await deps.secrets.get(TENANT, 'NFSE_CERTIFICATE@pj')).toContain(
      'sealed:NFSE_CERTIFICATE@pj:',
    )
    expect(
      (await setup.save(TENANT, { ...SETUP, city: 'Campinas' }))
        .certificateName,
    ).toBe('company.pem')
    expect((await setup.get(TENANT))?.city).toBe('Campinas')
  })

  it('uses the typed expiry for a pfx and needs a setup first', async () => {
    const deps = fullDeps()
    const upload = makeUploadIssuerCertificate(deps)
    const pfx = {
      fileName: 'company.pfx',
      mimeType: 'application/x-pkcs12',
      base64: base64('cert'),
      password: 'secret',
      expiresOn: '2026-10-20',
    }
    await expect(upload(TENANT, pfx)).rejects.toThrow(NotFoundError)
    await makeIssuerSetup(deps).save(TENANT, SETUP)
    expect((await upload(TENANT, pfx)).certificateState).toBe('EXPIRING_SOON')
  })

  it('grades a certificate and names unknown service codes', () => {
    expect(certificateStateOf('2026-10-01', '2026-10-08')).toBe('EXPIRED')
    expect(certificateStateOf('2027-10-01', '2026-10-08')).toBe('VALID')
    expect(serviceCodeOf('99.99')).toEqual({
      code: '99.99',
      description: '99.99',
    })
  })

  async function withCompany() {
    const deps = fullDeps()
    await deps.entities.save(
      createFinancialEntity({
        id: 'pj',
        tenantId: TENANT,
        kind: 'PJ',
        name: 'Company',
        taxId: '11222333000181',
        taxRegime: 'SIMPLES_NACIONAL',
      }),
    )
    return deps
  }

  it('tests the issuer and reports a failed check', async () => {
    const deps = await withCompany()
    expect(await makeTestIssuer(deps)(TENANT)).toEqual({
      protocol: 'OK',
      elapsedMs: 0,
    })
    const failing = {
      ...deps.issuer,
      id: 'fake',
      check: async () => ({ ok: false, message: null }),
    }
    await expect(
      makeTestIssuer({ ...deps, issuer: failing as never })(TENANT),
    ).rejects.toThrow(ProviderError)
    const noted = {
      ...failing,
      check: async () => ({ ok: true, message: 'proto-1' }),
    }
    expect(
      (await makeTestIssuer({ ...deps, issuer: noted as never })(TENANT))
        .protocol,
    ).toBe('proto-1')
    const refused = {
      ...failing,
      check: async () => ({ ok: false, message: 'expired key' }),
    }
    await expect(
      makeTestIssuer({ ...deps, issuer: refused as never })(TENANT),
    ).rejects.toThrow('expired key')
  })

  it('checks the issuer with the scope of the company entity', async () => {
    const deps = await withCompany()
    const scopes: unknown[] = []
    const probe = {
      ...deps.issuer,
      id: 'fake',
      check: async (scope: unknown) => {
        scopes.push(scope)
        return { ok: true, message: null }
      },
    }
    await makeTestIssuer({ ...deps, issuer: probe as never })(TENANT)
    expect(scopes).toEqual([{ tenantId: TENANT, entityId: 'pj' }])
  })

  it('refuses to test the issuer of a tenant with no company, without calling it', async () => {
    const deps = fullDeps()
    const check = vi.fn(async () => ({ ok: true, message: null }))
    const probe = { ...deps.issuer, id: 'fake', check }
    await expect(
      makeTestIssuer({ ...deps, issuer: probe as never })('tenant-without-pj'),
    ).rejects.toThrow(NotFoundError)
    expect(check).not.toHaveBeenCalled()
  })
})

describe('invoices', () => {
  it('converts a foreign amount to BRL', () => {
    expect(
      brlOf(invoice({ id: 'a', amount: Money.of(1000, 'USD'), fxRate: 5 }))
        .cents,
    ).toBe(5000)
    expect(
      brlOf(invoice({ id: 'b', amount: Money.of(1000, 'USD') })).cents,
    ).toBe(0)
  })

  it('criterion 5: a BRL invoice counts its amount, a USD one its typed BRL total', () => {
    expect(brlOf(invoice({ id: 'a', amount: Money.of(777) })).cents).toBe(777)
    const typed = brlOf(
      invoice({
        id: 'b',
        amount: Money.of(239900, 'USD'),
        brlAmountCents: 1205815,
      }),
    )
    expect(typed).toEqual(Money.of(1205815, 'BRL'))
  })

  it('criterion 5: the typed BRL total wins over a stored rate', () => {
    const both = invoice({
      id: 'c',
      amount: Money.of(1000, 'USD'),
      fxRate: 5,
      brlAmountCents: 5123,
    })
    expect(brlOf(both).cents).toBe(5123)
  })

  it('criterion 1: issuing sends the typed BRL total to the issuer untouched', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(client)
    await deps.invoices.save(
      invoice({
        id: 'usd',
        status: 'DRAFT',
        amount: Money.of(239900, 'USD'),
        isExport: true,
        brlAmountCents: 1205815,
      }),
    )
    await makeIssueInvoice(deps)(TENANT, 'usd')
    expect(deps.issuer.drafts).toHaveLength(1)
    expect(deps.issuer.drafts[0]).toMatchObject({
      amountCents: 239900,
      currency: 'USD',
      brlAmountCents: 1205815,
    })
  })

  it('criterion 2: a USD draft without a BRL total is refused before the issuer', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(client)
    await deps.invoices.save(
      invoice({
        id: 'usd',
        status: 'DRAFT',
        amount: Money.of(239900, 'USD'),
        isExport: true,
        brlAmountCents: null,
      }),
    )
    await expect(makeIssueInvoice(deps)(TENANT, 'usd')).rejects.toThrow(
      'A foreign currency invoice needs its BRL total before issuing.',
    )
    expect(deps.issuer.drafts).toHaveLength(0)
    expect((await deps.invoices.findById(TENANT, 'usd'))?.status).toBe('DRAFT')
  })

  it('criterion 2 boundary: a BRL draft needs no BRL total to issue', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(client)
    await deps.invoices.save(invoice({ id: 'brl', status: 'DRAFT' }))
    await makeIssueInvoice(deps)(TENANT, 'brl')
    expect(deps.issuer.drafts[0]).toMatchObject({ brlAmountCents: 100000 })
  })

  it('lists the company invoices with the client name', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(client)
    await deps.invoices.save(invoice({ id: 'i1', templateId: 'tpl' }))
    await deps.invoices.save(
      invoice({ id: 'i2', clientId: 'gone', competence: '2026-08' }),
    )
    const list = makeListInvoices(deps)
    const page = await list(TENANT, { limit: 50 })
    expect(page.items.map(i => [i.id, i.client, i.recurring])).toEqual([
      ['i1', 'Client Inc', true],
      ['i2', '', false],
    ])
    expect(
      (await list(TENANT, { limit: 50, month: '2026-08', status: 'ISSUED' }))
        .items,
    ).toHaveLength(1)
  })

  it('issues a draft once, with its BRL total', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(client)
    await deps.invoices.save(invoice({ id: 'd', status: 'DRAFT' }))
    const issue = makeIssueInvoice(deps)
    const issued = await issue(TENANT, 'd')
    expect(issued).toMatchObject({
      status: 'ISSUED',
      number: '1',
      externalId: 'invoice:d',
    })
    expect(deps.audit.events.at(-1)).toMatchObject({ action: 'invoice.issue' })
    await expect(issue(TENANT, 'd')).rejects.toThrow(ValidationError)
    await expect(issue(TENANT, 'nope')).rejects.toThrow(NotFoundError)
    await deps.invoices.save(
      invoice({ id: 'orphan', status: 'DRAFT', clientId: 'gone' }),
    )
    await expect(issue(TENANT, 'orphan')).rejects.toThrow(NotFoundError)
  })

  it('criterion 16: audits the Sefin rejection of an issue', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(client)
    await deps.invoices.save(invoice({ id: 'd', status: 'DRAFT' }))
    const rejection = { code: 'E0314', message: 'E0314: Invalid amount' }
    deps.issuer.issued.set('invoice:d', {
      externalId: 'DPS-1',
      number: null,
      status: 'REJECTED',
      pdfUrl: null,
      xmlUrl: null,
      rejection,
    })
    await makeIssueInvoice(deps)(TENANT, 'd')
    expect(deps.audit.events.at(-1)).toMatchObject({
      action: 'invoice.issue',
      result: 'REJECTED',
      details: { externalId: 'DPS-1', issuer: 'fake', rejection },
    })
  })

  it('stores no external id when the issuer answers without one', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(client)
    await deps.invoices.save(invoice({ id: 'd', status: 'DRAFT' }))
    await deps.invoices.save(invoice({ id: 'e', status: 'DRAFT' }))
    const unnamed = {
      externalId: '',
      number: null,
      status: 'REJECTED' as const,
      pdfUrl: null,
      xmlUrl: null,
    }
    deps.issuer.issued.set('invoice:d', unnamed)
    deps.issuer.issued.set('invoice:e', unnamed)
    await makeIssueInvoice(deps)(TENANT, 'd')
    await makeIssueInvoice(deps)(TENANT, 'e')
    expect((await deps.invoices.findById(TENANT, 'd'))?.externalId).toBeNull()
    expect((await deps.invoices.findById(TENANT, 'e'))?.externalId).toBeNull()
  })

  it('criterion 16: an issue without a rejection leaves no rejection key', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(client)
    await deps.invoices.save(invoice({ id: 'd', status: 'DRAFT' }))
    await makeIssueInvoice(deps)(TENANT, 'd')
    expect(deps.audit.events.at(-1)?.details).toEqual({
      externalId: 'invoice:d',
      issuer: 'fake',
    })
  })

  it('criterion 16: a null rejection leaves no rejection key either', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(client)
    await deps.invoices.save(invoice({ id: 'd', status: 'DRAFT' }))
    deps.issuer.issued.set('invoice:d', {
      externalId: 'invoice:d',
      number: '1',
      status: 'ISSUED',
      pdfUrl: null,
      xmlUrl: null,
      rejection: null,
    })
    await makeIssueInvoice(deps)(TENANT, 'd')
    expect(deps.audit.events.at(-1)?.details).not.toHaveProperty('rejection')
  })

  it('invoices a company income for its payer', async () => {
    const deps = fullDeps()
    await deps.accounts.save(account({ id: 'op' }))
    await deps.accounts.save(account({ id: 'pf-1', entityId: 'pf' }))
    await deps.transactions.save(
      transaction({
        id: 'r1',
        accountId: 'op',
        amount: Money.of(5000),
        description: 'Client Inc',
      }),
    )
    await deps.transactions.save(
      transaction({
        id: 'r2',
        accountId: 'op',
        amount: Money.of(6000),
        description: 'Client Inc',
      }),
    )
    await deps.transactions.save(transaction({ id: 'out', accountId: 'op' }))
    await deps.transactions.save(
      transaction({ id: 'pf', accountId: 'pf-1', amount: Money.of(1) }),
    )
    const receipt = makeInvoiceReceipt(deps)
    await expect(receipt(TENANT, 'r1')).rejects.toThrow(NotFoundError)
    await deps.documents.put(TENANT, ISSUER_COLLECTION, 'pj', {
      ...SETUP,
      certificateName: null,
      certificateExpiresOn: null,
      certificateFingerprint: null,
    })
    await expect(receipt(TENANT, 'r1')).rejects.toThrow('choose its client')
    const payer = {
      ...client,
      id: 'payer',
      name: 'Client Inc',
      country: 'US',
    }
    await deps.invoices.saveClient(payer)
    await expect(receipt(TENANT, 'r1')).rejects.toThrow('choose its client')
    expect(await deps.invoices.all(TENANT, {})).toEqual([])
    await deps.invoices.saveClient({ ...payer, country: 'BR' })
    const first = await receipt(TENANT, 'r1')
    expect(first).toMatchObject({
      status: 'ISSUED',
      competence: '2026-10',
      isExport: false,
    })
    expect((await deps.transactions.findById(TENANT, 'r1'))?.invoiceId).toBe(
      first.id,
    )
    const second = await receipt(TENANT, 'r2')
    expect(second.clientId).toBe(first.clientId)
    await expect(receipt(TENANT, 'r1')).rejects.toThrow(
      'already has an invoice',
    )
    await expect(receipt(TENANT, 'out')).rejects.toThrow(ValidationError)
    await expect(receipt(TENANT, 'pf')).rejects.toThrow(ValidationError)
    await expect(receipt(TENANT, 'nope')).rejects.toThrow(NotFoundError)
  })
})

describe('invoice client profiles', () => {
  const ADDRESS = {
    street: 'Example Street',
    number: '10',
    complement: null,
    district: 'Downtown',
    city: 'Springfield',
    state: 'IL',
    postalCode: '62701',
  }
  const clientOf = (id: string, overrides: Record<string, unknown> = {}) => ({
    ...client,
    id,
    name: `Client ${id}`,
    ...overrides,
  })

  it('criterion 1: one profile per client from its newest invoice, newest first', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(clientOf('a'))
    await deps.invoices.saveClient(clientOf('b'))
    await deps.invoices.save(
      invoice({
        id: 'a1',
        clientId: 'a',
        issueOn: '2026-07-10',
        description: 'Old work',
        amount: Money.of(1000, 'USD'),
      }),
    )
    await deps.invoices.save(
      invoice({
        id: 'a2',
        clientId: 'a',
        issueOn: '2026-09-05',
        description: 'Latest A',
        serviceCode: '01.07',
        amount: Money.of(2500, 'USD'),
      }),
    )
    await deps.invoices.save(
      invoice({ id: 'b1', clientId: 'b', issueOn: '2026-08-01' }),
    )
    await deps.invoices.save(
      invoice({
        id: 'b2',
        clientId: 'b',
        issueOn: '2026-10-02',
        description: 'Latest B',
        serviceCode: '01.02',
        amount: Money.of(7000),
      }),
    )
    const profiles = await makeListInvoiceClients(deps)(TENANT)
    expect(profiles).toEqual([
      {
        client: { name: 'Client b', taxId: null, country: 'US', address: null },
        description: 'Latest B',
        serviceCode: '01.02',
        currency: 'BRL',
        amountCents: 7000,
        lastIssueOn: '2026-10-02',
      },
      {
        client: { name: 'Client a', taxId: null, country: 'US', address: null },
        description: 'Latest A',
        serviceCode: '01.07',
        currency: 'USD',
        amountCents: 2500,
        lastIssueOn: '2026-09-05',
      },
    ])
  })

  it('criterion 1 boundary: no invoices means no profiles', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(clientOf('a'))
    expect(await makeListInvoiceClients(deps)(TENANT)).toEqual([])
  })

  it('criterion 2: the same lastIssueOn orders by name ascending', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(clientOf('z', { name: 'Zeta Ltd' }))
    await deps.invoices.saveClient(clientOf('m', { name: 'Mu Ltd' }))
    await deps.invoices.saveClient(clientOf('a', { name: 'Alpha Ltd' }))
    // Invoice ids sort against the names, so only the name tie-break orders them.
    await deps.invoices.save(invoice({ id: 'i1', clientId: 'z' }))
    await deps.invoices.save(invoice({ id: 'i2', clientId: 'm' }))
    await deps.invoices.save(
      invoice({ id: 'i3', clientId: 'a', issueOn: '2026-08-30' }),
    )
    const profiles = await makeListInvoiceClients(deps)(TENANT)
    expect(profiles.map(p => p.client.name)).toEqual([
      'Mu Ltd',
      'Zeta Ltd',
      'Alpha Ltd',
    ])
  })

  it('criterion 3: a foreign client keeps its country, tax id and address, a BR client has none', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(
      clientOf('us', {
        name: 'Acme Inc',
        taxId: 'US-123',
        country: 'US',
        address: ADDRESS,
      }),
    )
    await deps.invoices.saveClient(
      clientOf('br', { name: 'Beta Ltda', country: 'BR', address: null }),
    )
    await deps.invoices.save(
      invoice({ id: 'i-us', clientId: 'us', issueOn: '2026-10-02' }),
    )
    await deps.invoices.save(
      invoice({ id: 'i-br', clientId: 'br', issueOn: '2026-10-01' }),
    )
    const profiles = await makeListInvoiceClients(deps)(TENANT)
    expect(profiles.map(p => p.client)).toEqual([
      { name: 'Acme Inc', taxId: 'US-123', country: 'US', address: ADDRESS },
      { name: 'Beta Ltda', taxId: null, country: 'BR', address: null },
    ])
  })

  it('criterion 4: another tenant and the personal entity never appear', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(clientOf('mine'))
    await deps.invoices.saveClient(
      clientOf('theirs', { tenantId: 'other', name: 'Foreign Tenant' }),
    )
    await deps.invoices.saveClient(
      clientOf('personal', { entityId: 'pf', name: 'Personal Client' }),
    )
    await deps.invoices.save(invoice({ id: 'i1', clientId: 'mine' }))
    await deps.invoices.save(
      invoice({ id: 'i2', clientId: 'theirs', tenantId: 'other' }),
    )
    await deps.invoices.save(
      invoice({ id: 'i3', clientId: 'personal', entityId: 'pf' }),
    )
    const profiles = await makeListInvoiceClients(deps)(TENANT)
    expect(profiles.map(p => p.client.name)).toEqual(['Client mine'])
  })

  it('criterion 5: drafts and issued count, cancelled and rejected invoices are ignored', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(clientOf('a'))
    await deps.invoices.saveClient(clientOf('b'))
    await deps.invoices.saveClient(clientOf('c'))
    await deps.invoices.save(
      invoice({
        id: 'a-issued',
        clientId: 'a',
        issueOn: '2026-08-01',
        description: 'Issued A',
      }),
    )
    await deps.invoices.save(
      invoice({
        id: 'a-cancelled',
        clientId: 'a',
        status: 'CANCELLED',
        issueOn: '2026-10-01',
        description: 'Wrong data',
      }),
    )
    await deps.invoices.save(
      invoice({
        id: 'b-draft',
        clientId: 'b',
        status: 'DRAFT',
        issueOn: '2026-09-01',
        description: 'Draft B',
      }),
    )
    await deps.invoices.save(
      invoice({ id: 'c-cancelled', clientId: 'c', status: 'CANCELLED' }),
    )
    await deps.invoices.save(
      invoice({
        id: 'b-rejected',
        clientId: 'b',
        status: 'REJECTED',
        issueOn: '2026-11-01',
        description: 'Refused B',
      }),
    )
    const profiles = await makeListInvoiceClients(deps)(TENANT)
    expect(profiles.map(p => [p.client.name, p.description])).toEqual([
      ['Client b', 'Draft B'],
      ['Client a', 'Issued A'],
    ])
  })

  it('criterion 1 tie: the same issueOn keeps the invoice created last', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(clientOf('a'))
    await deps.invoices.save(
      invoice({
        id: 'a-first',
        clientId: 'a',
        description: 'Created first',
        createdAt: new Date('2026-09-01T10:00:00Z'),
      }),
    )
    await deps.invoices.save(
      invoice({
        id: 'z-second',
        clientId: 'a',
        description: 'Created last',
        createdAt: new Date('2026-09-01T11:00:00Z'),
      }),
    )
    const profiles = await makeListInvoiceClients(deps)(TENANT)
    expect(profiles.map(p => p.description)).toEqual(['Created last'])
  })

  it('criterion 6: an invoice whose client row is missing is skipped', async () => {
    const deps = fullDeps()
    await deps.invoices.saveClient(clientOf('a'))
    await deps.invoices.save(invoice({ id: 'i1', clientId: 'a' }))
    await deps.invoices.save(invoice({ id: 'i2', clientId: 'gone' }))
    const profiles = await makeListInvoiceClients(deps)(TENANT)
    expect(profiles.map(p => p.client.name)).toEqual(['Client a'])
  })
})

describe('payroll', () => {
  it('saves a month and shows the sheet with twelve months of revenue', async () => {
    const deps = fullDeps()
    const payroll = makePayroll(deps)
    const empty = await payroll.sheet(TENANT)
    expect(empty.current).toMatchObject({
      month: '2026-10-01',
      proLabore: { cents: 0 },
    })
    await deps.invoices.save(invoice({ id: 'i', competence: '2026-05' }))
    await payroll.save(TENANT, '2026-09', {
      proLaboreCents: 1,
      salariesCents: 2,
      fgtsCents: 3,
    })
    const sheet = await payroll.save(TENANT, '2026-10', {
      proLaboreCents: 500000,
      salariesCents: 0,
      fgtsCents: 0,
    })
    expect(sheet.current.proLabore.cents).toBe(500000)
    expect(sheet.history.map(entry => entry.month)).toEqual(['2026-09-01'])
    expect(sheet.revenue12.cents).toBe(100000)
  })
})
