import { describe, expect, it } from 'vitest'
import { NotFoundError } from '@/errors/errors'
import { invoice } from '@/testing/deps.test-helpers'
import { InMemoryInvoiceRepository } from '@/testing/records'
import { TENANT } from '@/testing/scenario.test-helpers'

const EXPECTED = {
  serviceCode: '01.01',
  competence: '2026-09',
  isExport: false,
  currency: 'BRL',
  brlAmountCents: null,
}

async function repoWith(...ids: string[]) {
  const repo = new InMemoryInvoiceRepository()
  for (const id of ids) {
    await repo.save(invoice({ id, status: 'DRAFT' }))
  }
  return repo
}

describe('in-memory DPS number reservation', () => {
  it('returns the same number when one invoice reserves twice and advances once', async () => {
    const repo = await repoWith('a', 'b')
    const first = await repo.reserveDpsNumber(TENANT, 'a', '1', EXPECTED)
    expect(first).toEqual({ series: '1', number: 1 })
    expect(await repo.reserveDpsNumber(TENANT, 'a', '1', EXPECTED)).toEqual(
      first,
    )
    expect(await repo.reserveDpsNumber(TENANT, 'b', '1', EXPECTED)).toEqual({
      series: '1',
      number: 2,
    })
  })

  it('gives consecutive numbers per entity and starts another entity at 1', async () => {
    const repo = await repoWith('a', 'b')
    await repo.save(invoice({ id: 'c', status: 'DRAFT', entityId: 'other' }))
    expect(
      (await repo.reserveDpsNumber(TENANT, 'a', '1', EXPECTED))?.number,
    ).toBe(1)
    expect(
      (await repo.reserveDpsNumber(TENANT, 'b', '1', EXPECTED))?.number,
    ).toBe(2)
    expect(
      (await repo.reserveDpsNumber(TENANT, 'c', '1', EXPECTED))?.number,
    ).toBe(1)
  })

  it('returns one number for concurrent reserves of the same invoice', async () => {
    const repo = await repoWith('a', 'b')
    const reserved = await Promise.all(
      Array.from({ length: 5 }, () =>
        repo.reserveDpsNumber(TENANT, 'a', '1', EXPECTED),
      ),
    )
    expect(new Set(reserved.map(dps => dps?.number))).toEqual(new Set([1]))
    expect(
      (await repo.reserveDpsNumber(TENANT, 'b', '1', EXPECTED))?.number,
    ).toBe(2)
  })

  it('saves a draft only while it is a draft with no reservation', async () => {
    const repo = await repoWith('a', 'b')
    await repo.save(invoice({ id: 'issued' }))
    const edited = invoice({ id: 'a', status: 'DRAFT', description: 'Edited' })
    expect(await repo.saveDraft(edited)).toBe(true)
    expect((await repo.findById(TENANT, 'a'))?.description).toBe('Edited')
    await repo.reserveDpsNumber(TENANT, 'b', '1', EXPECTED)
    const late = invoice({ id: 'b', status: 'DRAFT', description: 'Late' })
    expect(await repo.saveDraft(late)).toBe(false)
    expect(
      await repo.saveDraft(invoice({ id: 'issued', status: 'DRAFT' })),
    ).toBe(false)
    expect(await repo.saveDraft(invoice({ id: 'missing' }))).toBe(false)
    expect((await repo.findById(TENANT, 'b'))?.description).not.toBe('Late')
  })

  it('refuses to reserve for an invoice that does not exist', async () => {
    const repo = await repoWith()
    await expect(
      repo.reserveDpsNumber(TENANT, 'missing', '1', EXPECTED),
    ).rejects.toThrow(NotFoundError)
  })

  it('stores the reservation on the invoice and reads it back', async () => {
    const repo = await repoWith('a')
    const dps = await repo.reserveDpsNumber(TENANT, 'a', '1', EXPECTED)
    expect((await repo.findById(TENANT, 'a'))?.dps).toEqual(dps)
  })

  it('keeps the reservation when a stale copy of the invoice is saved', async () => {
    const repo = await repoWith('a')
    const stale = invoice({ id: 'a', status: 'DRAFT', description: 'Edited' })
    const dps = await repo.reserveDpsNumber(TENANT, 'a', '1', EXPECTED)
    await repo.save(stale)
    expect(await repo.findById(TENANT, 'a')).toMatchObject({
      description: 'Edited',
      dps,
    })
  })
})

describe('guarded in-memory DPS number reservation', () => {
  const MISMATCHES = [
    ['service code', { ...EXPECTED, serviceCode: '01.07' }],
    ['competence', { ...EXPECTED, competence: '2026-10' }],
    ['export flag', { ...EXPECTED, isExport: true }],
  ] as const

  it.each(MISMATCHES)(
    'returns null and leaves the sequence alone when the %s differs',
    async (_field, expected) => {
      const repo = await repoWith('a', 'b')
      expect(await repo.reserveDpsNumber(TENANT, 'a', '1', expected)).toBeNull()
      expect((await repo.findById(TENANT, 'a'))?.dps ?? null).toBeNull()
      expect(await repo.reserveDpsNumber(TENANT, 'b', '1', EXPECTED)).toEqual({
        series: '1',
        number: 1,
      })
    },
  )

  it('reserves once the stored fields match what was expected', async () => {
    const repo = await repoWith('a')
    await repo.save(
      invoice({
        id: 'a',
        status: 'DRAFT',
        serviceCode: '01.07',
        competence: '2026-10',
        isExport: true,
        brlAmountCents: null,
      }),
    )
    expect(
      await repo.reserveDpsNumber(TENANT, 'a', '1', {
        serviceCode: '01.07',
        competence: '2026-10',
        isExport: true,
        currency: 'BRL',
        brlAmountCents: null,
      }),
    ).toEqual({ series: '1', number: 1 })
  })

  it('returns the number a draft already holds whatever is expected', async () => {
    const repo = await repoWith('a', 'b')
    const held = await repo.reserveDpsNumber(TENANT, 'a', '1', EXPECTED)
    for (const [, expected] of MISMATCHES) {
      expect(await repo.reserveDpsNumber(TENANT, 'a', '1', expected)).toEqual(
        held,
      )
    }
    expect(
      (await repo.reserveDpsNumber(TENANT, 'b', '1', EXPECTED))?.number,
    ).toBe(2)
  })

  it('still reports an unknown invoice as not found, not as a mismatch', async () => {
    const repo = await repoWith()
    await expect(
      repo.reserveDpsNumber(TENANT, 'missing', '1', {
        ...EXPECTED,
        serviceCode: '01.07',
      }),
    ).rejects.toThrow(NotFoundError)
  })
})
