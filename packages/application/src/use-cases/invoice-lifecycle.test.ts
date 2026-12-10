import { describe, expect, it } from 'vitest'
import { ValidationError } from '@cashdeck/domain'
import { NotFoundError } from '@/errors/errors'
import {
  type InvoiceIssuer,
  type IssuedInvoice,
  type IssuerScope,
} from '@/ports/providers'
import { fullDeps, invoice } from '@/testing/deps.test-helpers'
import { TENANT } from '@/testing/scenario.test-helpers'
import { makeInvoiceLifecycle } from '@/use-cases/invoice-lifecycle'
import { makeIssueInvoice } from '@/use-cases/invoices'

const REASON = 'Amount issued by mistake'

const issued = (overrides: Partial<IssuedInvoice> = {}): IssuedInvoice => ({
  externalId: 'ext-1',
  number: '42',
  status: 'ISSUED',
  pdfUrl: 'https://issuer.test/ext-1.pdf',
  xmlUrl: 'https://issuer.test/ext-1.xml',
  ...overrides,
})

function setup() {
  const deps = fullDeps()
  return { deps, lifecycle: makeInvoiceLifecycle(deps) }
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

describe('invoice lifecycle', () => {
  it('polls processing invoices and stores the documents once issued', async () => {
    const { deps, lifecycle } = setup()
    deps.issuer.issued.set('ext-1', issued())
    deps.issuer.issued.set(
      'ext-2',
      issued({
        externalId: 'ext-2',
        status: 'PROCESSING',
        number: null,
        pdfUrl: null,
        xmlUrl: null,
      }),
    )
    await deps.invoices.save(
      invoice({ id: 'a', status: 'PROCESSING', externalId: 'ext-1' }),
    )
    await deps.invoices.save(
      invoice({ id: 'b', status: 'PROCESSING', externalId: 'ext-2' }),
    )
    await deps.invoices.save(
      invoice({ id: 'c', status: 'PROCESSING', externalId: 'missing' }),
    )
    await deps.invoices.save(invoice({ id: 'd', status: 'PROCESSING' }))

    const result = await lifecycle.poll(TENANT)
    expect(result).toMatchObject({ checked: 4, changed: 1 })
    expect(result.failures).toEqual([
      { invoiceId: 'c', reason: expect.stringContaining('missing') },
    ])
    expect(await deps.invoices.findById(TENANT, 'a')).toMatchObject({
      status: 'ISSUED',
      number: '42',
      pdfUrl: 'https://issuer.test/ext-1.pdf',
    })
    const pdf = await deps.invoices.findFile(TENANT, 'a', 'PDF')
    expect(pdf).toMatchObject({
      fileName: 'nfse-42.pdf',
      mimeType: 'application/pdf',
    })
    expect(text(pdf?.bytes ?? new Uint8Array())).toBe(
      'document:https://issuer.test/ext-1.pdf',
    )
    expect(await deps.invoices.findFile(TENANT, 'a', 'XML')).toMatchObject({
      fileName: 'nfse-42.xml',
      mimeType: 'application/xml',
    })
    expect(deps.audit.events.map(event => event.action)).toEqual([
      'invoice.status',
    ])
    expect(await deps.invoices.findFile(TENANT, 'b', 'PDF')).toBeNull()
  })

  it('refreshes by external id and keeps known values', async () => {
    const { deps, lifecycle } = setup()
    deps.issuer.issued.set(
      'ext-1',
      issued({ number: null, pdfUrl: null, xmlUrl: null }),
    )
    await deps.invoices.save(
      invoice({
        id: 'a',
        externalId: 'ext-1',
        number: '7',
        pdfUrl: 'https://issuer.test/a.pdf',
      }),
    )
    const refreshed = await lifecycle.refreshExternal(TENANT, 'ext-1')
    expect(refreshed).toMatchObject({
      number: '7',
      pdfUrl: 'https://issuer.test/a.pdf',
      xmlUrl: null,
    })
    expect(deps.audit.events).toHaveLength(0)
    expect(await deps.invoices.findFile(TENANT, 'a', 'PDF')).not.toBeNull()
    await lifecycle.refreshExternal(TENANT, 'ext-1')
    expect(await lifecycle.refreshExternal(TENANT, 'unknown')).toBeNull()
  })

  it('criterion 16: audits the Sefin rejection on a status change to REJECTED', async () => {
    const { deps, lifecycle } = setup()
    const rejection = { code: 'E0314', message: 'E0314: Invalid amount' }
    deps.issuer.issued.set(
      'ext-1',
      issued({
        status: 'REJECTED',
        number: null,
        pdfUrl: null,
        xmlUrl: null,
        rejection,
      }),
    )
    await deps.invoices.save(
      invoice({ id: 'a', status: 'PROCESSING', externalId: 'ext-1' }),
    )
    await lifecycle.poll(TENANT)
    expect(deps.audit.events).toHaveLength(1)
    expect(deps.audit.events[0]).toMatchObject({
      action: 'invoice.status',
      result: 'REJECTED',
      details: { from: 'PROCESSING', externalId: 'ext-1', rejection },
    })
  })

  it('criterion 16: a status change without a rejection leaves no rejection key', async () => {
    const { deps, lifecycle } = setup()
    deps.issuer.issued.set('ext-1', issued())
    await deps.invoices.save(
      invoice({ id: 'a', status: 'PROCESSING', externalId: 'ext-1' }),
    )
    await lifecycle.poll(TENANT)
    expect(deps.audit.events[0]?.details).toEqual({
      from: 'PROCESSING',
      externalId: 'ext-1',
    })
  })

  it('criterion 16: a null rejection leaves no rejection key either', async () => {
    const { deps, lifecycle } = setup()
    deps.issuer.issued.set('ext-1', issued({ rejection: null }))
    await deps.invoices.save(
      invoice({ id: 'a', status: 'PROCESSING', externalId: 'ext-1' }),
    )
    await lifecycle.poll(TENANT)
    expect(deps.audit.events[0]?.details).not.toHaveProperty('rejection')
  })

  it('keeps going when a document download fails', async () => {
    const { deps, lifecycle } = setup()
    deps.issuer.download = async () => {
      throw new Error('offline')
    }
    deps.issuer.issued.set('ext-1', issued())
    await deps.invoices.save(
      invoice({ id: 'a', status: 'PROCESSING', externalId: 'ext-1' }),
    )
    expect((await lifecycle.poll(TENANT)).changed).toBe(1)
    expect(await deps.invoices.findFile(TENANT, 'a', 'PDF')).toBeNull()
  })

  it('serves stored documents and fetches missing ones on demand', async () => {
    const { deps, lifecycle } = setup()
    await deps.invoices.save(
      invoice({ id: 'a', number: null, xmlUrl: 'https://issuer.test/a.xml' }),
    )
    const xml = await lifecycle.file(TENANT, 'a', 'XML')
    expect(xml.fileName).toBe('nfse-a.xml')
    expect(await lifecycle.file(TENANT, 'a', 'XML')).toBe(
      await deps.invoices.findFile(TENANT, 'a', 'XML'),
    )
    await expect(lifecycle.file(TENANT, 'a', 'PDF')).rejects.toThrow(
      NotFoundError,
    )
    await expect(lifecycle.file(TENANT, 'nope', 'PDF')).rejects.toThrow(
      NotFoundError,
    )
  })

  it('cancels drafts locally and issued invoices at the issuer', async () => {
    const { deps, lifecycle } = setup()
    deps.issuer.issued.set('ext-1', issued())
    await deps.invoices.save(invoice({ id: 'draft', status: 'DRAFT' }))
    await deps.invoices.save(
      invoice({ id: 'done', status: 'ISSUED', externalId: 'ext-1' }),
    )
    await deps.invoices.save(
      invoice({ id: 'busy', status: 'PROCESSING', externalId: 'ext-1' }),
    )

    expect(await lifecycle.cancel(TENANT, 'draft', REASON)).toMatchObject({
      status: 'CANCELLED',
      cancelReason: REASON,
    })
    expect(await lifecycle.cancel(TENANT, 'done', REASON)).toMatchObject({
      status: 'CANCELLED',
    })
    expect(deps.issuer.issued.get('ext-1')?.status).toBe('CANCELLED')
    expect(
      deps.audit.events.map(event => [
        event.action,
        event.actor,
        event.details.from,
      ]),
    ).toEqual([
      ['invoice.cancel', 'USER', 'DRAFT'],
      ['invoice.cancel', 'USER', 'ISSUED'],
    ])
    await expect(lifecycle.cancel(TENANT, 'busy', REASON)).rejects.toThrow(
      ValidationError,
    )
    await expect(lifecycle.cancel(TENANT, 'nope', REASON)).rejects.toThrow(
      NotFoundError,
    )
  })

  it('stores the documents when an invoice is issued at once', async () => {
    const deps = fullDeps()
    deps.issuer.issue = async () => issued()
    await deps.invoices.saveClient({
      id: 'client',
      tenantId: TENANT,
      entityId: 'pj',
      name: 'Client',
      taxId: '11222333000181',
      country: 'BR',
    })
    await deps.invoices.save(invoice({ id: 'a', status: 'DRAFT' }))
    await makeIssueInvoice(deps)(TENANT, 'a')
    expect(await deps.invoices.findFile(TENANT, 'a', 'PDF')).not.toBeNull()
    expect(await deps.invoices.findFile(TENANT, 'a', 'XML')).not.toBeNull()
  })
})

describe('the issuer scope of an invoice call', () => {
  const OWN = { tenantId: TENANT, entityId: 'ent-own' }

  function spied() {
    const { deps, lifecycle } = setup()
    const scopes: Record<string, IssuerScope[]> = {
      get: [],
      cancel: [],
      download: [],
    }
    const { get, cancel, download } = deps.issuer
    deps.issuer.get = async (id: string, scope: IssuerScope) => {
      scopes.get?.push(scope)
      return get.call(deps.issuer, id, scope)
    }
    deps.issuer.cancel = async (
      id: string,
      reason: string,
      scope: IssuerScope,
    ) => {
      scopes.cancel?.push(scope)
      return cancel.call(deps.issuer, id, reason, scope)
    }
    deps.issuer.download = async (url: string, scope: IssuerScope) => {
      scopes.download?.push(scope)
      return download.call(deps.issuer, url, scope)
    }
    return { deps, lifecycle, scopes }
  }

  it('refreshes with the tenant and the entity of the invoice', async () => {
    const { deps, lifecycle, scopes } = spied()
    deps.issuer.issued.set('ext-1', issued({ status: 'PROCESSING' }))
    await deps.invoices.save(
      invoice({
        id: 'a',
        status: 'PROCESSING',
        externalId: 'ext-1',
        entityId: 'ent-own',
      }),
    )
    await lifecycle.refreshExternal(TENANT, 'ext-1')
    expect(scopes.get).toEqual([OWN])
  })

  it('cancels an issued invoice with its own scope', async () => {
    const { deps, lifecycle, scopes } = spied()
    deps.issuer.issued.set('ext-1', issued())
    await deps.invoices.save(
      invoice({ id: 'a', externalId: 'ext-1', entityId: 'ent-own' }),
    )
    await lifecycle.cancel(TENANT, 'a', REASON)
    expect(scopes.cancel).toEqual([OWN])
  })

  it('does not call the issuer to cancel a draft', async () => {
    const { deps, lifecycle, scopes } = spied()
    await deps.invoices.save(
      invoice({ id: 'a', status: 'DRAFT', entityId: 'ent-own' }),
    )
    await lifecycle.cancel(TENANT, 'a', REASON)
    expect(scopes.cancel).toEqual([])
  })

  it('downloads a document with its own scope, on demand and when refreshed', async () => {
    const { deps, lifecycle, scopes } = spied()
    await deps.invoices.save(
      invoice({
        id: 'a',
        entityId: 'ent-own',
        pdfUrl: 'https://issuer.test/a.pdf',
      }),
    )
    await lifecycle.file(TENANT, 'a', 'PDF')
    expect(scopes.download).toEqual([OWN])
    deps.issuer.issued.set('ext-2', issued({ externalId: 'ext-2' }))
    await deps.invoices.save(
      invoice({
        id: 'b',
        status: 'PROCESSING',
        externalId: 'ext-2',
        entityId: 'ent-other',
      }),
    )
    await lifecycle.refreshExternal(TENANT, 'ext-2')
    expect(scopes.download?.slice(1)).toEqual([
      { tenantId: TENANT, entityId: 'ent-other' },
      { tenantId: TENANT, entityId: 'ent-other' },
    ])
  })
})

describe('an issuer that changes the external id', () => {
  it('stores the id the issuer answers with and audits the previous one', async () => {
    const { deps, lifecycle } = setup()
    deps.issuer.issued.set('dps-1', issued({ externalId: 'key-1' }))
    await deps.invoices.save(
      invoice({ id: 'a', status: 'PROCESSING', externalId: 'dps-1' }),
    )
    const refreshed = await lifecycle.refreshExternal(TENANT, 'dps-1')
    expect(refreshed?.externalId).toBe('key-1')
    expect((await deps.invoices.findById(TENANT, 'a'))?.externalId).toBe(
      'key-1',
    )
    expect(await deps.invoices.findByExternalId(TENANT, 'key-1')).toMatchObject(
      { id: 'a' },
    )
    expect(deps.audit.events).toHaveLength(1)
    expect(deps.audit.events[0]?.details).toMatchObject({
      from: 'PROCESSING',
      externalId: 'dps-1',
    })
  })

  it('stores the new id even when the status has not moved', async () => {
    const { deps, lifecycle } = setup()
    deps.issuer.issued.set(
      'dps-1',
      issued({ externalId: 'key-1', status: 'PROCESSING' }),
    )
    await deps.invoices.save(
      invoice({ id: 'a', status: 'PROCESSING', externalId: 'dps-1' }),
    )
    await lifecycle.refreshExternal(TENANT, 'dps-1')
    expect((await deps.invoices.findById(TENANT, 'a'))?.externalId).toBe(
      'key-1',
    )
  })

  it('keeps the stored id when the issuer answers without one', async () => {
    const { deps, lifecycle } = setup()
    deps.issuer.issued.set('dps-1', issued({ externalId: '' }))
    await deps.invoices.save(
      invoice({ id: 'a', status: 'PROCESSING', externalId: 'dps-1' }),
    )
    await lifecycle.refreshExternal(TENANT, 'dps-1')
    expect((await deps.invoices.findById(TENANT, 'a'))?.externalId).toBe(
      'dps-1',
    )
  })

  it('keeps the stored id when the issuer answers with the same one', async () => {
    const { deps, lifecycle } = setup()
    deps.issuer.issued.set('ext-1', issued())
    await deps.invoices.save(
      invoice({ id: 'a', status: 'PROCESSING', externalId: 'ext-1' }),
    )
    await lifecycle.refreshExternal(TENANT, 'ext-1')
    expect((await deps.invoices.findById(TENANT, 'a'))?.externalId).toBe(
      'ext-1',
    )
  })
})

function recordingIssuer(id: string, numbering: 'DPS' | 'ISSUER') {
  const calls: string[] = []
  const issuer: InvoiceIssuer = {
    id,
    numbering,
    async issue(_draft, key) {
      calls.push('issue')
      return issued({ externalId: key })
    },
    async get(externalId) {
      calls.push('get')
      return issued({ externalId })
    },
    async cancel(externalId) {
      calls.push('cancel')
      return issued({ externalId, status: 'CANCELLED' })
    },
    async download(url) {
      calls.push('download')
      return new TextEncoder().encode(`${id}:${url}`)
    },
    async check() {
      calls.push('check')
      return { ok: true, message: null }
    },
  }
  return { issuer, calls }
}

function routed(issuers: 'map' | 'none' | 'other') {
  const base = fullDeps()
  const sefin = recordingIssuer('sefin', 'DPS')
  const notaas = recordingIssuer('notaas', 'ISSUER')
  const other = recordingIssuer('other', 'ISSUER')
  const map = new Map<string, InvoiceIssuer>([
    ['notaas', notaas.issuer],
    ['sefin', sefin.issuer],
  ])
  const deps = {
    ...base,
    issuer: sefin.issuer,
    ...(issuers === 'none'
      ? {}
      : {
          issuers: issuers === 'map' ? map : new Map([['other', other.issuer]]),
        }),
  }
  return { base, deps, sefin, notaas, lifecycle: makeInvoiceLifecycle(deps) }
}

describe('criterion 4: an invoice talks to the issuer recorded on it', () => {
  it('refreshes a notaas invoice at notaas while the selected issuer is sefin', async () => {
    const { base, sefin, notaas, lifecycle } = routed('map')
    await base.invoices.save(
      invoice({
        id: 'a',
        issuer: 'notaas',
        externalId: 'ext-1',
        status: 'PROCESSING',
      }),
    )
    await lifecycle.refreshExternal(TENANT, 'ext-1')
    expect(notaas.calls).toContain('get')
    expect(sefin.calls).toEqual([])
  })

  it('polls a notaas invoice at notaas', async () => {
    const { base, sefin, notaas, lifecycle } = routed('map')
    await base.invoices.save(
      invoice({
        id: 'a',
        issuer: 'notaas',
        externalId: 'ext-1',
        status: 'PROCESSING',
      }),
    )
    await lifecycle.poll(TENANT)
    expect(notaas.calls).toContain('get')
    expect(sefin.calls).toEqual([])
  })

  it('cancels a notaas invoice at notaas', async () => {
    const { base, sefin, notaas, lifecycle } = routed('map')
    await base.invoices.save(
      invoice({ id: 'a', issuer: 'notaas', externalId: 'ext-1' }),
    )
    await lifecycle.cancel(TENANT, 'a', REASON)
    expect(notaas.calls).toEqual(['cancel'])
    expect(sefin.calls).toEqual([])
  })

  it('downloads the document of a notaas invoice from notaas, stored or on demand', async () => {
    const { base, sefin, notaas, lifecycle } = routed('map')
    await base.invoices.save(
      invoice({
        id: 'a',
        issuer: 'notaas',
        externalId: 'ext-1',
        pdfUrl: 'https://notaas.test/a.pdf',
        xmlUrl: 'https://notaas.test/a.xml',
      }),
    )
    const file = await lifecycle.file(TENANT, 'a', 'PDF')
    expect(text(file.bytes)).toBe('notaas:https://notaas.test/a.pdf')
    const stored = await lifecycle.storeFiles(
      (await base.invoices.findById(TENANT, 'a')) as never,
    )
    expect(stored).toBe(1)
    expect(sefin.calls).toEqual([])
  })

  it('still sends a sefin invoice to the sefin issuer', async () => {
    const { base, sefin, notaas, lifecycle } = routed('map')
    await base.invoices.save(
      invoice({ id: 'a', issuer: 'sefin', externalId: 'ext-1' }),
    )
    await lifecycle.cancel(TENANT, 'a', REASON)
    expect(sefin.calls).toEqual(['cancel'])
    expect(notaas.calls).toEqual([])
  })
})

describe('criterion 5: an unknown issuer id falls back to the selected issuer', () => {
  it('falls back when the id is not in the map', async () => {
    const { base, sefin, lifecycle } = routed('other')
    await base.invoices.save(
      invoice({ id: 'a', issuer: 'legacy', externalId: 'ext-1' }),
    )
    await lifecycle.cancel(TENANT, 'a', REASON)
    expect(sefin.calls).toEqual(['cancel'])
  })

  it('falls back when there is no map at all', async () => {
    const { base, sefin, lifecycle } = routed('none')
    await base.invoices.save(
      invoice({
        id: 'a',
        issuer: 'notaas',
        externalId: 'ext-1',
        status: 'PROCESSING',
      }),
    )
    await lifecycle.refreshExternal(TENANT, 'ext-1')
    expect(sefin.calls).toContain('get')
  })

  it('falls back on the download path too', async () => {
    const { base, sefin, lifecycle } = routed('other')
    await base.invoices.save(
      invoice({
        id: 'a',
        issuer: 'legacy',
        externalId: 'ext-1',
        pdfUrl: 'https://x.test/a.pdf',
      }),
    )
    const file = await lifecycle.file(TENANT, 'a', 'PDF')
    expect(text(file.bytes)).toBe('sefin:https://x.test/a.pdf')
    expect(sefin.calls).toEqual(['download'])
  })
})
