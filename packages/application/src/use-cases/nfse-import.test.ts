import { describe, expect, it, vi } from 'vitest'
import { Money } from '@cashdeck/domain'
import {
  type DistributedNfse,
  type IssuerScope,
  type NfseDistribution,
  type NfseLot,
} from '@/ports/providers'
import { fullDeps, invoice } from '@/testing/deps.test-helpers'
import { FakeNfseDistribution } from '@/testing/providers'
import { NOW, TENANT } from '@/testing/scenario.test-helpers'
import { makeNfseImport } from '@/use-cases/nfse-import'

const COMPANY_TAX_ID = '11222333000181'
const TAKER_CNPJ = '11444777000161'
const CURSOR = 'nfse-distribution'
const UNIDENTIFIED = 'Tomador não identificado'

const ADDRESS = {
  street: 'Main St',
  number: '100',
  complement: null,
  district: 'Downtown',
  city: 'Springfield',
  state: 'IL',
  postalCode: '62701',
}

const keyOf = (seed: number) => String(seed).padStart(50, '0')
const dpsOf = (seed: number) => `DPS${String(seed).padStart(42, '0')}`

function note(
  seed: number,
  overrides: Partial<DistributedNfse> = {},
): DistributedNfse {
  return {
    accessKey: keyOf(seed),
    number: String(seed),
    competence: '2026-11',
    brlCents: 2050580,
    isExport: false,
    issuedOn: '2026-11-03',
    serviceCode: '01.01',
    description: 'Software development services',
    dpsId: dpsOf(seed),
    foreign: null,
    taker: {
      name: 'FICTIONAL BUYER SA',
      taxId: TAKER_CNPJ,
      country: 'BR',
      address: null,
    },
    ...overrides,
  }
}

const lotOf = (
  lastNsu: number,
  notes: DistributedNfse[] = [],
  cancelledKeys: string[] = [],
): NfseLot => ({ lastNsu, notes, cancelledKeys })

function setup() {
  const nfseDistribution = new FakeNfseDistribution()
  const deps = { ...fullDeps(), nfseDistribution }
  return { deps, fake: nfseDistribution, run: makeNfseImport(deps).run }
}

const stored = (deps: ReturnType<typeof setup>['deps']) =>
  deps.invoices.all(TENANT, {})

const cursorOf = async (deps: ReturnType<typeof setup>['deps']) =>
  deps.documents.get<{ nsu: number }>(TENANT, CURSOR, 'pj')

async function caught(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error) {
    return error as Error
  }
  throw new Error('expected the import to reject')
}

describe('nfse import: first and second run (criterion 2)', () => {
  it('stores each own note as an ISSUED invoice and moves the cursor', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(12, [note(1), note(2, { brlCents: 3600 })])

    const result = await run(TENANT)

    expect(result).toEqual({
      imported: 2,
      cancelled: 0,
      skipped: 0,
      lastNsu: 12,
    })
    const invoices = await stored(deps)
    expect(invoices).toHaveLength(2)
    const first = invoices.find(row => row.externalId === keyOf(1))
    expect(first).toMatchObject({
      tenantId: TENANT,
      entityId: 'pj',
      templateId: null,
      issuer: 'sefin',
      number: '1',
      status: 'ISSUED',
      amount: Money.of(2050580),
      fxRate: null,
      brlAmountCents: 2050580,
      isExport: false,
      competence: '2026-11',
      issueOn: '2026-11-03',
      description: 'Software development services',
      serviceCode: '01.01',
      pdfUrl: null,
      xmlUrl: null,
      cancelReason: null,
      createdAt: NOW,
    })
    expect(first?.dps ?? null).toBeNull()
    expect(
      invoices.find(row => row.externalId === keyOf(2))?.brlAmountCents,
    ).toBe(3600)
    expect(await cursorOf(deps)).toEqual({ nsu: 12 })
  })

  it('asks the ADN with the company scope and tax id, from NSU 0', async () => {
    const { fake, run } = setup()
    await run(TENANT)
    expect(fake.calls[0]).toEqual({
      nsu: 0,
      scope: { tenantId: TENANT, entityId: 'pj' } satisfies IssuerScope,
      taxId: COMPANY_TAX_ID,
    })
  })

  it('a second run inserts nothing and asks from the stored NSU', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(12, [note(1), note(2)])
    await run(TENANT)

    const second = await run(TENANT)

    expect(second).toEqual({
      imported: 0,
      cancelled: 0,
      skipped: 0,
      lastNsu: 12,
    })
    expect(await stored(deps)).toHaveLength(2)
    expect(fake.calls.at(-1)?.nsu).toBe(12)
  })

  it('starts from the NSU the cursor holds', async () => {
    const { deps, fake, run } = setup()
    await deps.documents.put(TENANT, CURSOR, 'pj', { nsu: 40 })
    fake.lots[40] = lotOf(45, [note(1)])

    const result = await run(TENANT)

    expect(fake.calls[0]?.nsu).toBe(40)
    expect(result.lastNsu).toBe(45)
    expect(await cursorOf(deps)).toEqual({ nsu: 45 })
  })

  it('carries an export note as exactly vServ cents with isExport', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(3, [note(1, { brlCents: 1, isExport: true })])
    await run(TENANT)
    const [only] = await stored(deps)
    expect(only).toMatchObject({
      isExport: true,
      amount: Money.of(1),
      brlAmountCents: 1,
    })
  })

  it('refuses a note with an empty access key and stores nothing under it', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(3, [note(1, { accessKey: '' })])
    await expect(run(TENANT)).rejects.toThrow()
    expect(await stored(deps)).toEqual([])
    expect(await cursorOf(deps)).toBeNull()
  })
})

describe('nfse import: duplicates (criterion 3)', () => {
  it('skips a note whose access key is already an external id', async () => {
    const { deps, fake, run } = setup()
    await deps.invoices.save(invoice({ id: 'old', externalId: keyOf(1) }))
    fake.lots[0] = lotOf(5, [note(1), note(2)])

    const result = await run(TENANT)

    expect(result).toMatchObject({ imported: 1, skipped: 1 })
    expect(await stored(deps)).toHaveLength(2)
  })

  it('skips a note the company already holds under the same number and month', async () => {
    const { deps, fake, run } = setup()
    await deps.invoices.save(
      invoice({
        id: 'notaas',
        issuer: 'notaas',
        externalId: 'notaas-invoice-1',
        number: '0007',
        competence: '2026-11',
      }),
    )
    await deps.invoices.save(
      invoice({ id: 'other-month', number: '8', competence: '2026-10' }),
    )
    await deps.invoices.save(
      invoice({
        id: 'personal',
        entityId: 'pf',
        number: '9',
        competence: '2026-11',
      }),
    )
    fake.lots[0] = lotOf(5, [note(7), note(8), note(9)])

    const result = await run(TENANT)

    expect(result).toMatchObject({ imported: 2, skipped: 1 })
    const imported = (await stored(deps)).filter(row => row.issuer === 'sefin')
    expect(imported.map(row => row.number).sort()).toEqual(['8', '9'])
  })

  it('waits while another issuer still processes an unnumbered note of that month', async () => {
    const { deps, fake, run } = setup()
    const queued = invoice({
      id: 'queued',
      issuer: 'notaas',
      externalId: 'notaas-invoice-2',
      status: 'PROCESSING',
      number: null,
      competence: '2026-11',
    })
    await deps.invoices.save(queued)
    await deps.invoices.save(
      invoice({
        id: 'own-processing',
        issuer: 'sefin',
        externalId: 'DPS-other',
        status: 'PROCESSING',
        number: null,
        competence: '2026-10',
      }),
    )
    fake.lots[0] = lotOf(5, [note(42)])

    const error = await caught(run(TENANT))

    expect(error.message).toContain('NFS-e import stopped after NSU 0')
    expect(error.message).toContain('queued')
    expect(await cursorOf(deps)).toBeNull()
    expect(
      (await stored(deps)).filter(row => row.issuer === 'sefin'),
    ).toHaveLength(1)

    await deps.invoices.save({ ...queued, status: 'ISSUED', number: '42' })
    const result = await run(TENANT)

    expect(result).toMatchObject({ imported: 0, skipped: 1, lastNsu: 5 })
  })

  it('does not wait on an unnumbered note of its own issuer', async () => {
    const { deps, fake, run } = setup()
    await deps.invoices.save(
      invoice({
        id: 'own-processing',
        issuer: 'sefin',
        externalId: 'DPS-other',
        status: 'PROCESSING',
        number: null,
        competence: '2026-11',
      }),
    )
    fake.lots[0] = lotOf(5, [note(43)])

    expect(await run(TENANT)).toMatchObject({ imported: 1, lastNsu: 5 })
  })

  it('skips a note whose DPS id is still the stored external id', async () => {
    const { deps, fake, run } = setup()
    await deps.invoices.save(invoice({ id: 'old', externalId: dpsOf(1) }))
    fake.lots[0] = lotOf(5, [note(1)])

    const result = await run(TENANT)

    expect(result).toMatchObject({ imported: 0, skipped: 1 })
    const invoices = await stored(deps)
    expect(invoices.map(row => row.id)).toEqual(['old'])
    expect(deps.audit.events).toEqual([])
  })

  it('does not look up a null DPS id', async () => {
    const { deps, fake, run } = setup()
    await deps.invoices.save(invoice({ id: 'old', externalId: null }))
    fake.lots[0] = lotOf(5, [note(1, { dpsId: null })])
    const result = await run(TENANT)
    expect(result).toMatchObject({ imported: 1, skipped: 0 })
  })

  it('stores the same note once when a lot repeats it', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(5, [note(1), note(1)])

    const result = await run(TENANT)

    expect(result).toMatchObject({ imported: 1, skipped: 1 })
    expect(await stored(deps)).toHaveLength(1)
  })
})

describe('nfse import: cancellations (criterion 4)', () => {
  it('cancels an invoice imported by an earlier run', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(5, [note(1)])
    await run(TENANT)
    fake.lots[5] = lotOf(9, [], [keyOf(1)])

    const result = await run(TENANT)

    expect(result).toMatchObject({ imported: 0, cancelled: 1, lastNsu: 9 })
    const [only] = await stored(deps)
    expect(only?.status).toBe('CANCELLED')
  })

  it('cancels a note imported in the same lot', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(6, [note(1)], [keyOf(1)])

    const result = await run(TENANT)

    expect(result).toMatchObject({ imported: 1, cancelled: 1 })
    const [only] = await stored(deps)
    expect(only?.status).toBe('CANCELLED')
  })

  it('ignores a cancelled key it does not know', async () => {
    const { deps, fake, run } = setup()
    await deps.invoices.save(invoice({ id: 'other', externalId: 'x' }))
    fake.lots[0] = lotOf(6, [], [keyOf(99)])

    const result = await run(TENANT)

    expect(result).toMatchObject({ cancelled: 0, lastNsu: 6 })
    const [only] = await stored(deps)
    expect(only).toMatchObject({ id: 'other', status: 'ISSUED' })
    expect(deps.audit.events).toEqual([])
  })

  it('does not count or audit an invoice that is already cancelled', async () => {
    const { deps, fake, run } = setup()
    await deps.invoices.save(
      invoice({ id: 'gone', externalId: keyOf(1), status: 'CANCELLED' }),
    )
    fake.lots[0] = lotOf(6, [], [keyOf(1)])

    const result = await run(TENANT)

    expect(result.cancelled).toBe(0)
    expect(deps.audit.events).toEqual([])
  })
})

describe('nfse import: clients (criterion 5)', () => {
  it('uses the client found by tax id and does not create another', async () => {
    const { deps, fake, run } = setup()
    await deps.invoices.saveClient({
      id: 'known',
      tenantId: TENANT,
      entityId: 'pj',
      name: 'Another Name',
      taxId: TAKER_CNPJ,
      country: 'BR',
      address: null,
    })
    fake.lots[0] = lotOf(5, [note(1)])
    await run(TENANT)
    const [only] = await stored(deps)
    expect(only?.clientId).toBe('known')
    expect((await deps.invoices.findClient(TENANT, 'known'))?.name).toBe(
      'Another Name',
    )
  })

  it('falls back to the name and never rewrites a client with a masked tax id', async () => {
    const { deps, fake, run } = setup()
    const masked = {
      id: 'masked',
      tenantId: TENANT,
      entityId: 'pj',
      name: 'FICTIONAL BUYER SA',
      taxId: '11.444.777/0001-61',
      country: 'BR',
      address: null,
    }
    await deps.invoices.saveClient(masked)
    fake.lots[0] = lotOf(5, [note(1)])
    await run(TENANT)
    const [only] = await stored(deps)
    expect(only?.clientId).toBe('masked')
    expect(await deps.invoices.findClient(TENANT, 'masked')).toEqual(masked)
  })

  it('creates a client with the taker tax id and country when none matches', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(5, [note(1)])
    await run(TENANT)
    const [only] = await stored(deps)
    expect(
      await deps.invoices.findClient(TENANT, only?.clientId ?? ''),
    ).toEqual({
      id: only?.clientId,
      tenantId: TENANT,
      entityId: 'pj',
      name: 'FICTIONAL BUYER SA',
      taxId: TAKER_CNPJ,
      country: 'BR',
      address: null,
    })
  })

  it('creates a US client for a foreign taker with no tax id', async () => {
    const { deps, fake, run } = setup()
    const taker = {
      name: 'FICTIONAL ABROAD INC',
      taxId: null,
      country: 'US',
      address: ADDRESS,
    }
    fake.lots[0] = lotOf(5, [note(1, { taker })])
    await run(TENANT)
    const [only] = await stored(deps)
    expect(
      await deps.invoices.findClient(TENANT, only?.clientId ?? ''),
    ).toMatchObject({
      name: 'FICTIONAL ABROAD INC',
      taxId: null,
      country: 'US',
      address: ADDRESS,
    })
  })

  it('finds a taker with no tax id by name', async () => {
    const { deps, fake, run } = setup()
    await deps.invoices.saveClient({
      id: 'abroad',
      tenantId: TENANT,
      entityId: 'pj',
      name: 'FICTIONAL ABROAD INC',
      taxId: null,
      country: 'US',
      address: null,
    })
    const taker = {
      name: 'FICTIONAL ABROAD INC',
      taxId: null,
      country: 'US',
      address: ADDRESS,
    }
    fake.lots[0] = lotOf(5, [note(1, { taker })])
    await run(TENANT)
    const [only] = await stored(deps)
    expect(only?.clientId).toBe('abroad')
    expect((await deps.invoices.findClient(TENANT, 'abroad'))?.address).toEqual(
      ADDRESS,
    )
  })

  it('keeps the address a client already has', async () => {
    const { deps, fake, run } = setup()
    const typed = { ...ADDRESS, street: 'Typed Street' }
    const taker = {
      name: 'FICTIONAL ABROAD INC',
      taxId: null,
      country: 'US',
      address: ADDRESS,
    }
    await deps.invoices.saveClient({
      ...taker,
      id: 'abroad',
      tenantId: TENANT,
      entityId: 'pj',
      address: typed,
    })
    fake.lots[0] = lotOf(5, [note(1, { taker })])
    await run(TENANT)
    expect((await deps.invoices.findClient(TENANT, 'abroad'))?.address).toEqual(
      typed,
    )
  })

  it('stores an export in its invoiced currency with the BRL total', async () => {
    const { deps, fake, run } = setup()
    const foreign = { currency: 'USD', cents: 239900 }
    fake.lots[0] = lotOf(5, [note(1, { isExport: true, foreign })])
    await run(TENANT)
    expect((await stored(deps))[0]).toMatchObject({
      amount: Money.of(239900, 'USD'),
      brlAmountCents: 2050580,
    })
  })

  it('uses the unidentified name for a taker with an empty name', async () => {
    const { deps, fake, run } = setup()
    const taker = { name: '', taxId: null, country: 'BR', address: null }
    fake.lots[0] = lotOf(5, [note(1, { taker })])
    await run(TENANT)
    const [only] = await stored(deps)
    expect(
      await deps.invoices.findClient(TENANT, only?.clientId ?? ''),
    ).toMatchObject({
      name: UNIDENTIFIED,
      taxId: null,
      country: 'BR',
    })
  })

  it('reuses the client its own lot just created for the same taker', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(5, [note(1), note(2)])
    await run(TENANT)
    const invoices = await stored(deps)
    expect(new Set(invoices.map(row => row.clientId)).size).toBe(1)
  })
})

describe('nfse import: failures keep the cursor (criterion 6)', () => {
  function failingAfter(fake: FakeNfseDistribution, failAt: number) {
    const original = new Error('adn down')
    const distribution: NfseDistribution = {
      after: async (nsu, scope, taxId) => {
        if (nsu === failAt) throw original
        return fake.after(nsu, scope, taxId)
      },
    }
    return { distribution, original }
  }

  it('keeps the first lot, names the NSU it started after and keeps the cursor', async () => {
    const { deps, fake } = setup()
    const { distribution, original } = failingAfter(fake, 10)
    fake.lots[0] = lotOf(10, [note(1)])
    const run = makeNfseImport({ ...deps, nfseDistribution: distribution }).run

    const error = await caught(run(TENANT))

    expect(error.message).toBe('NFS-e import stopped after NSU 10: adn down')
    expect(error.cause).toBe(original)
    expect(await stored(deps)).toHaveLength(1)
    expect(await cursorOf(deps)).toEqual({ nsu: 10 })
  })

  it('names NSU 0 when the first lot fails and leaves no cursor', async () => {
    const { deps, fake, run } = setup()
    fake.failWith(new Error('certificate refused'))
    const error = await caught(run(TENANT))
    expect(error.message).toBe(
      'NFS-e import stopped after NSU 0: certificate refused',
    )
    expect(await cursorOf(deps)).toBeNull()
  })

  it('names a thrown value that is not an Error', async () => {
    const { fake, run } = setup()
    fake.failWith('socket closed')
    const error = await caught(run(TENANT))
    expect(error.message).toBe(
      'NFS-e import stopped after NSU 0: socket closed',
    )
  })

  it('does not advance the cursor when a note fails to store', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(10, [note(1), note(2)])
    const save = deps.invoices.save.bind(deps.invoices)
    vi.spyOn(deps.invoices, 'save').mockImplementation(async row => {
      if (row.externalId === keyOf(2)) throw new Error('db down')
      return save(row)
    })

    const error = await caught(run(TENANT))

    expect(error.message).toBe('NFS-e import stopped after NSU 0: db down')
    expect(await cursorOf(deps)).toBeNull()
  })

  it('does not advance the cursor when a cancellation fails to store', async () => {
    const { deps, fake, run } = setup()
    await deps.invoices.save(invoice({ id: 'old', externalId: keyOf(1) }))
    fake.lots[0] = lotOf(10, [], [keyOf(1)])
    vi.spyOn(deps.invoices, 'save').mockRejectedValue(new Error('db down'))

    const error = await caught(run(TENANT))

    expect(error.message).toBe('NFS-e import stopped after NSU 0: db down')
    expect(await cursorOf(deps)).toBeNull()
  })

  it('retries the failed lot on the next run without duplicating', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(10, [note(1), note(2)])
    const save = deps.invoices.save.bind(deps.invoices)
    const spy = vi
      .spyOn(deps.invoices, 'save')
      .mockImplementation(async row => {
        if (row.externalId === keyOf(2)) throw new Error('db down')
        return save(row)
      })
    await caught(run(TENANT))
    spy.mockRestore()

    const result = await run(TENANT)

    expect(result).toMatchObject({ imported: 1, skipped: 1, lastNsu: 10 })
    expect(await stored(deps)).toHaveLength(2)
  })
})

describe('nfse import: lot limits (criterion 7)', () => {
  it('reads at most 5 lots per run and keeps the cursor at the last one', async () => {
    const { deps, fake, run } = setup()
    for (let nsu = 0; nsu < 10; nsu += 1) {
      fake.lots[nsu] = lotOf(nsu + 1)
    }

    const result = await run(TENANT)

    expect(fake.calls.map(call => call.nsu)).toEqual([0, 1, 2, 3, 4])
    expect(result.lastNsu).toBe(5)
    expect(await cursorOf(deps)).toEqual({ nsu: 5 })
  })

  it('continues the next day from where the cap stopped it', async () => {
    const { fake, run } = setup()
    for (let nsu = 0; nsu < 10; nsu += 1) {
      fake.lots[nsu] = lotOf(nsu + 1)
    }
    await run(TENANT)
    fake.calls.length = 0

    await run(TENANT)

    expect(fake.calls[0]?.nsu).toBe(5)
  })

  it('stops when the lot does not advance the NSU', async () => {
    const { fake, run } = setup()
    fake.lots[0] = lotOf(3, [note(1)])

    const result = await run(TENANT)

    expect(fake.calls.map(call => call.nsu)).toEqual([0, 3])
    expect(result).toMatchObject({ imported: 1, lastNsu: 3 })
  })

  it('does not store the notes of a lot that does not advance', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(0, [note(1)])
    const result = await run(TENANT)
    expect(result).toMatchObject({ imported: 0, lastNsu: 0 })
    expect(await stored(deps)).toEqual([])
  })

  it('sums the counts over the lots it reads', async () => {
    const { fake, run } = setup()
    fake.lots[0] = lotOf(4, [note(1), note(2)])
    fake.lots[4] = lotOf(8, [note(3), note(2)], [keyOf(1)])

    const result = await run(TENANT)

    expect(result).toEqual({
      imported: 3,
      cancelled: 1,
      skipped: 1,
      lastNsu: 8,
    })
  })
})

describe('nfse import: audit (criterion 9)', () => {
  it('records one system event per imported invoice', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(5, [note(1)])
    await run(TENANT)
    const [only] = await stored(deps)
    expect(deps.audit.events).toHaveLength(1)
    expect(deps.audit.events[0]).toMatchObject({
      tenantId: TENANT,
      actor: 'SYSTEM',
      action: 'invoice.import',
      subjectId: only?.id,
      rail: null,
      result: 'ISSUED',
      details: { accessKey: keyOf(1), number: '1', competence: '2026-11' },
      at: NOW,
    })
  })

  it('records a cancel event for each cancelled invoice', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(5, [note(1)], [keyOf(1)])
    await run(TENANT)
    const [only] = await stored(deps)
    const cancel = deps.audit.events.filter(
      event => event.action === 'invoice.import.cancel',
    )
    expect(cancel).toHaveLength(1)
    expect(cancel[0]).toMatchObject({
      tenantId: TENANT,
      actor: 'SYSTEM',
      subjectId: only?.id,
      result: 'CANCELLED',
      at: NOW,
    })
  })

  it('gives every event its own id', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(5, [note(1), note(2)])
    await run(TENANT)
    const ids = deps.audit.events.map(event => event.id)
    expect(new Set(ids).size).toBe(2)
  })

  it('records no event for a skipped note', async () => {
    const { deps, fake, run } = setup()
    fake.lots[0] = lotOf(5, [note(1)])
    await run(TENANT)
    deps.audit.events.length = 0
    fake.lots[5] = lotOf(9, [note(1)])
    await run(TENANT)
    expect(deps.audit.events).toEqual([])
  })
})
