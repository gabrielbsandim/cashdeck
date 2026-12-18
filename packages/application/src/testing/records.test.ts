import { describe, expect, it } from 'vitest'
import { Money, ValidationError } from '@cashdeck/domain'
import type { InvoiceClient } from '@/ports/records'
import { generateExportSchema } from '@/dtos/accountant-export'
import { saveRailCredentialsSchema } from '@/dtos/rails'
import { NotFoundError } from '@/errors/errors'
import { transaction } from '@/testing/deps.test-helpers'
import {
  InMemoryCardBillRepository,
  InMemoryInstitutionRepository,
  InMemoryInvoiceRepository,
  InMemoryTransactionRepository,
  InMemoryTransferRepository,
} from '@/testing/records'
import { InMemoryEntityRepository } from '@/testing/repositories'
import { TENANT } from '@/testing/scenario.test-helpers'
import {
  FakeCertificateInspector,
  FakeMailboxAuthorizer,
} from '@/testing/services'
import {
  decodeUpload,
  requireEntity,
  requireEntityById,
} from '@/use-cases/shared'

describe('record fakes', () => {
  it('inserts only transactions not stored yet', async () => {
    const repo = new InMemoryTransactionRepository()
    await repo.save(transaction({ id: 'a', accountId: 'x', externalId: 'e1' }))
    await repo.save(transaction({ id: 'b', accountId: 'x' }))
    const inserted = await repo.saveNew([
      transaction({ id: 'c', accountId: 'x', externalId: 'e1' }),
      transaction({ id: 'd', accountId: 'y', externalId: 'e1' }),
      transaction({ id: 'e', accountId: 'x' }),
    ])
    expect(inserted).toBe(2)
    const first = await repo.list(TENANT, {}, { limit: 3 })
    const rest = await repo.list(
      TENANT,
      {},
      { cursor: first.nextCursor, limit: 3 },
    )
    expect([first.items.length, rest.items.length, rest.nextCursor]).toEqual([
      3,
      1,
      null,
    ])
  })

  it('fills the merchant, bank category and installment a stored transaction lacks', async () => {
    const repo = new InMemoryTransactionRepository()
    const installment = { number: 2, count: 4, purchaseOn: null }
    await repo.save(transaction({ id: 'a', accountId: 'x', externalId: 'e1' }))
    await repo.save(
      transaction({
        id: 'b',
        accountId: 'x',
        externalId: 'e2',
        merchant: 'Kept',
        installment,
      }),
    )
    await repo.saveNew([
      transaction({
        id: 'c',
        accountId: 'x',
        externalId: 'e1',
        merchant: 'Loja',
        bankCategory: 'Shopping',
        installment,
      }),
      transaction({ id: 'd', accountId: 'x', externalId: 'e2' }),
    ])
    expect(await repo.findById(TENANT, 'a')).toMatchObject({
      merchant: 'Loja',
      bankCategory: 'Shopping',
      installment,
    })
    expect(await repo.findById(TENANT, 'b')).toMatchObject({
      merchant: 'Kept',
      installment,
    })
  })

  it('refreshes the branding of a known institution only with a logo', async () => {
    const repo = new InMemoryInstitutionRepository()
    const plain = { id: 'i1', tenantId: TENANT, name: 'Bank', manual: false }
    expect(await repo.ensure(plain)).toBe(plain)
    expect(await repo.ensure({ ...plain, id: 'i2' })).toBe(plain)
    expect(
      await repo.ensure({
        ...plain,
        id: 'i3',
        imageUrl: 'https://l.example/a',
      }),
    ).toEqual({
      ...plain,
      connectorId: null,
      imageUrl: 'https://l.example/a',
      primaryColor: null,
    })
    expect(
      await repo.ensure({
        ...plain,
        id: 'i4',
        connectorId: 7,
        imageUrl: 'https://l.example/b',
        primaryColor: '000000',
      }),
    ).toMatchObject({ id: 'i1', connectorId: 7, primaryColor: '000000' })
  })

  it('keeps one card bill per due date, newest first', async () => {
    const repo = new InMemoryCardBillRepository()
    const bill = (
      id: string,
      dueOn: string,
      cents: number,
      accountId = 'c',
    ) => ({
      id,
      tenantId: TENANT,
      accountId,
      externalId: null,
      closesOn: null,
      dueOn,
      total: Money.of(cents),
      minimum: null,
    })
    await repo.saveAll([
      bill('a', '2026-08-10', 100),
      bill('b', '2026-09-10', 200),
      bill('o', '2026-09-10', 1, 'other'),
    ])
    await repo.saveAll([bill('c', '2026-08-10', 150)])
    const listed = await repo.list(TENANT, ['c'])
    expect(listed.map(b => [b.dueOn, b.total.cents])).toEqual([
      ['2026-09-10', 200],
      ['2026-08-10', 150],
    ])
    expect(await repo.list('other-tenant', ['c'])).toEqual([])
  })

  it('lists transfers newest first', async () => {
    const repo = new InMemoryTransferRepository()
    const transfer = (id: string, at: string) => ({
      id,
      tenantId: TENANT,
      kind: 'PRO_LABORE' as const,
      amount: Money.of(1),
      at: new Date(at),
      rail: 'PIX',
      fromAccountId: 'a',
      toAccountId: 'b',
      document: null,
    })
    await repo.save(transfer('old', '2026-10-01T00:00:00Z'))
    await repo.save(transfer('new', '2026-10-05T00:00:00Z'))
    const list = await repo.list(TENANT, {
      from: new Date('2026-10-01T00:00:00Z'),
      to: new Date('2026-11-01T00:00:00Z'),
    })
    expect(list.map(row => row.id)).toEqual(['new', 'old'])
  })

  it('finds no entity of a missing kind', async () => {
    const entities = new InMemoryEntityRepository()
    expect(await entities.findByKind(TENANT, 'PJ')).toBeNull()
    await expect(requireEntity(entities, TENANT, 'PJ')).rejects.toThrow(
      NotFoundError,
    )
    await expect(requireEntityById(entities, TENANT, 'pj')).rejects.toThrow(
      NotFoundError,
    )
  })
})

describe('InMemoryTransactionRepository.claimForTransfer', () => {
  const seeded = async () => {
    const repo = new InMemoryTransactionRepository()
    await repo.save(transaction({ id: 'a', accountId: 'x' }))
    return repo
  }

  it('links a line that has no transfer yet and says so', async () => {
    const repo = await seeded()
    expect(await repo.claimForTransfer(TENANT, 'a', 'pix:b1')).toBe(true)
    expect((await repo.findById(TENANT, 'a'))?.transferGroupId).toBe('pix:b1')
  })

  it('refuses a line that belongs to another transfer and leaves it alone', async () => {
    const repo = await seeded()
    await repo.claimForTransfer(TENANT, 'a', 'pix:b1')
    expect(await repo.claimForTransfer(TENANT, 'a', 'pix:b2')).toBe(false)
    expect((await repo.findById(TENANT, 'a'))?.transferGroupId).toBe('pix:b1')
  })

  it('answers true again for the transfer that already holds the line', async () => {
    const repo = await seeded()
    await repo.claimForTransfer(TENANT, 'a', 'pix:b1')
    expect(await repo.claimForTransfer(TENANT, 'a', 'pix:b1')).toBe(true)
    expect((await repo.findById(TENANT, 'a'))?.transferGroupId).toBe('pix:b1')
  })

  it('lets one of two concurrent claims win', async () => {
    const repo = await seeded()
    const answers = await Promise.all([
      repo.claimForTransfer(TENANT, 'a', 'pix:b1'),
      repo.claimForTransfer(TENANT, 'a', 'pix:b2'),
    ])
    expect(answers.filter(Boolean)).toHaveLength(1)
  })

  it('finds no line of another tenant or with another id', async () => {
    const repo = await seeded()
    expect(await repo.claimForTransfer('other-tenant', 'a', 'pix:b1')).toBe(
      false,
    )
    expect(await repo.claimForTransfer(TENANT, 'missing', 'pix:b1')).toBe(false)
    expect((await repo.findById(TENANT, 'a'))?.transferGroupId).toBeNull()
  })

  it('changes nothing else on the line', async () => {
    const repo = await seeded()
    const before = await repo.findById(TENANT, 'a')
    await repo.claimForTransfer(TENANT, 'a', 'pix:b1')
    expect(await repo.findById(TENANT, 'a')).toEqual({
      ...before,
      transferGroupId: 'pix:b1',
    })
  })
})

describe('InMemoryInvoiceRepository.findClientByTaxId', () => {
  const TAX_ID = '11444777000161'
  const client = (id: string, overrides: Partial<InvoiceClient> = {}) => ({
    id,
    tenantId: TENANT,
    entityId: 'pj',
    name: `Client ${id}`,
    taxId: TAX_ID,
    country: 'BR',
    address: null,
    ...overrides,
  })

  async function seeded(clients: InvoiceClient[]) {
    const repo = new InMemoryInvoiceRepository()
    for (const item of clients) await repo.saveClient(item)
    return repo
  }

  it('returns the client of that tenant and entity with exactly that tax id', async () => {
    const repo = new InMemoryInvoiceRepository()
    await repo.saveClient(client('c1', { taxId: '52998224725' }))
    await repo.saveClient(client('c2'))
    expect(await repo.findClientByTaxId(TENANT, 'pj', TAX_ID)).toEqual(
      client('c2'),
    )
  })

  it('returns the oldest id when two clients match, whatever the save order', async () => {
    const repo = new InMemoryInvoiceRepository()
    await repo.saveClient(client('c9'))
    await repo.saveClient(client('c2'))
    await repo.saveClient(client('c5'))
    expect((await repo.findClientByTaxId(TENANT, 'pj', TAX_ID))?.id).toBe('c2')
  })

  it('returns null for another tenant, another entity or no match', async () => {
    const repo = await seeded([
      client('c1'),
      client('c2', { tenantId: 'other-tenant', taxId: '52998224725' }),
    ])
    expect(
      await repo.findClientByTaxId('other-tenant', 'pj', TAX_ID),
    ).toBeNull()
    expect(
      await repo.findClientByTaxId(TENANT, 'other-entity', TAX_ID),
    ).toBeNull()
    expect(await repo.findClientByTaxId(TENANT, 'pj', '52998224725')).toBeNull()
  })

  it('matches the stored tax id exactly, not by prefix or formatting', async () => {
    const repo = await seeded([client('c1')])
    expect(
      await repo.findClientByTaxId(TENANT, 'pj', '1144477700016'),
    ).toBeNull()
    expect(
      await repo.findClientByTaxId(TENANT, 'pj', '11.444.777/0001-61'),
    ).toBeNull()
  })

  it('never matches a client with a null tax id', async () => {
    const repo = await seeded([client('c1', { taxId: null })])
    expect(await repo.findClientByTaxId(TENANT, 'pj', '')).toBeNull()
  })
})

describe('service fakes', () => {
  it('refuses an empty certificate and a bad authorization code', async () => {
    expect(() =>
      new FakeCertificateInspector().inspect({
        fileName: 'a.pem',
        bytes: new Uint8Array(),
      }),
    ).toThrow(ValidationError)
    await expect(new FakeMailboxAuthorizer().exchange('bad')).rejects.toThrow(
      ValidationError,
    )
  })
})

describe('uploads and schemas', () => {
  it('decodes base64 within the size limit', () => {
    expect(decodeUpload(btoa('hi'))).toEqual(new Uint8Array([104, 105]))
    expect(() => decodeUpload('%%%')).toThrow('not valid base64')
    expect(() => decodeUpload('')).toThrow('empty')
    expect(() => decodeUpload(btoa('x'.repeat(5 * 1024 * 1024 + 1)))).toThrow(
      '5 MB',
    )
  })

  it('needs a custom range in order and at least one credential', () => {
    const base = { items: ['INVOICES'] }
    expect(
      generateExportSchema.safeParse({ ...base, period: 'LAST_MONTH' }).success,
    ).toBe(true)
    expect(
      generateExportSchema.safeParse({ ...base, period: 'CUSTOM' }).success,
    ).toBe(false)
    expect(
      generateExportSchema.safeParse({
        ...base,
        period: 'CUSTOM',
        from: '2026-02-01',
        to: '2026-01-01',
      }).success,
    ).toBe(false)
    expect(
      generateExportSchema.safeParse({
        ...base,
        period: 'CUSTOM',
        from: '2026-01-01',
        to: '2026-02-01',
      }).success,
    ).toBe(true)
    expect(saveRailCredentialsSchema.safeParse({}).success).toBe(false)
    expect(
      saveRailCredentialsSchema.safeParse({ apiKey: 'abcd' }).success,
    ).toBe(true)
  })
})
