import { describe, expect, it, vi } from 'vitest'
import { addDays, type Bill, Money } from '@cashdeck/domain'
import { ConflictError } from '@/errors/errors'
import { type ChatAction, EMPTY_DETAILS } from '@/ports/chat'
import { type InternalTransfer } from '@/ports/records'
import {
  account,
  bill,
  fullDeps,
  transaction,
} from '@/testing/deps.test-helpers'
import { TENANT } from '@/testing/scenario.test-helpers'
import { makeRecordTransfer } from '@/use-cases/finance'
import { makeMonthlyClose } from '@/use-cases/monthly-close'
import { makePayroll } from '@/use-cases/payroll'
import { makeTransferSweep } from '@/use-cases/transfer-sweep'

const CLOCK = '2026-10-10T12:00:00Z'
const AMOUNT = 496_000
const PJ_TAX_ID = '11222333000181'
const PF_TAX_ID = '52998224725'
const STRANGER = '11144477735'

// The action is created on 2026-10-05 and its Pix is paid on 2026-10-06.
const CREATED_AT = '2026-10-05T15:00:00Z'
const PAID_AT = '2026-10-06T14:00:00Z'

type Seed = {
  billId?: string
  purpose?: string | null
  status?: ChatAction['status']
  createdAt?: string
  toAccountId?: string
}

function purposeAction(seed: Seed = {}): ChatAction {
  const billId = seed.billId ?? 'bill-1'
  const purpose = seed.purpose === undefined ? 'PRO_LABORE' : seed.purpose
  return {
    id: `sess-1.${billId}`,
    tenantId: TENANT,
    threadId: `sess-1.${billId}`,
    messageId: `sess-1.${billId}`,
    tool: 'SEND_PIX',
    status: seed.status ?? 'CONFIRMED',
    entity: 'PJ',
    needsEntity: false,
    target: {
      contactId: 'contact-1',
      amountCents: String(AMOUNT),
      ...(purpose && { purpose }),
      toAccountId: seed.toAccountId ?? 'pf-chk',
      billId,
    },
    details: EMPTY_DETAILS,
    result: null,
    error: null,
    createdAt: new Date(seed.createdAt ?? CREATED_AT),
    resolvedAt: null,
  }
}

const paidBill = (id: string, overrides: Partial<Bill> = {}): Bill =>
  bill({
    id,
    entityId: 'pj',
    kind: 'PIX_KEY',
    code: 'ana@example.com',
    amount: Money.of(AMOUNT),
    status: 'PAID',
    paidAt: new Date(PAID_AT),
    paidBy: 'RAIL',
    ...overrides,
  })

const debit = (
  id: string,
  bookedOn = '2026-10-06',
  overrides: Partial<Parameters<typeof transaction>[0]> = {},
) =>
  transaction({
    id,
    accountId: 'pj-chk',
    amount: Money.of(-AMOUNT),
    bookedOn,
    description: 'Pix sent',
    ...overrides,
  })

const credit = (id: string, bookedOn = '2026-10-06', accountId = 'pf-chk') =>
  transaction({
    id,
    accountId,
    amount: Money.of(AMOUNT),
    bookedOn,
    description: 'Pix received',
  })

const handTransfer = (
  id: string,
  overrides: Partial<InternalTransfer> = {},
): InternalTransfer => ({
  id,
  tenantId: TENANT,
  kind: 'PRO_LABORE',
  amount: Money.of(AMOUNT),
  at: new Date('2026-10-06T03:00:00.000Z'),
  rail: 'PIX',
  fromAccountId: 'pj-chk',
  toAccountId: 'pf-chk',
  document: null,
  ...overrides,
})

async function setup() {
  const deps = fullDeps()
  deps.clock.set(new Date(CLOCK))
  await deps.accounts.save(account({ id: 'pj-chk', entityId: 'pj' }))
  await deps.accounts.save(account({ id: 'pf-chk', entityId: 'pf' }))
  return { deps, sweep: makeTransferSweep(deps) }
}

type Scene = Awaited<ReturnType<typeof setup>>

async function seedPix(
  scene: Scene,
  seed: Seed = {},
  bills: Partial<Bill> = {},
) {
  const billId = seed.billId ?? 'bill-1'
  await scene.deps.chat.saveAction(purposeAction(seed))
  await scene.deps.bills.save(paidBill(billId, bills))
}

const save = (scene: Scene, ...lines: ReturnType<typeof debit>[]) =>
  Promise.all(lines.map(line => scene.deps.transactions.save(line)))

const groupOf = async (scene: Scene, id: string) =>
  (await scene.deps.transactions.findById(TENANT, id))?.transferGroupId

const everyTransfer = (scene: Scene) =>
  scene.deps.transfers.list(TENANT, {
    from: new Date('2000-01-01T00:00:00Z'),
    to: new Date('2100-01-01T00:00:00Z'),
  })

const recordedAudits = (scene: Scene) =>
  scene.deps.audit.events.filter(event => event.action === 'transfer.recorded')

describe('criterion 5 and 7: recording the paid Pix', () => {
  it('records one transfer from the debit line account to the account on the card', async () => {
    const scene = await setup()
    await scene.deps.accounts.save(account({ id: 'pf-main', entityId: 'pf' }))
    await seedPix(scene, { toAccountId: 'pf-main' })
    await save(scene, debit('line-1'))
    const result = await scene.sweep(TENANT)
    expect(result.recorded).toBe(1)
    expect(await scene.deps.transfers.findById(TENANT, 'pix:bill-1')).toEqual({
      id: 'pix:bill-1',
      tenantId: TENANT,
      kind: 'PRO_LABORE',
      amount: Money.of(AMOUNT),
      at: new Date('2026-10-06T03:00:00.000Z'),
      rail: 'PIX',
      fromAccountId: 'pj-chk',
      toAccountId: 'pf-main',
      document: null,
    })
    expect(await groupOf(scene, 'line-1')).toBe('pix:bill-1')
  })

  it('takes the kind from the purpose', async () => {
    const scene = await setup()
    await seedPix(scene, { purpose: 'PROFIT_DISTRIBUTION' })
    await save(scene, debit('line-1'))
    await scene.sweep(TENANT)
    expect(
      (await scene.deps.transfers.findById(TENANT, 'pix:bill-1'))?.kind,
    ).toBe('PROFIT_DISTRIBUTION')
  })

  it('takes the account of the line, wherever the company keeps it', async () => {
    const scene = await setup()
    await scene.deps.accounts.save(
      account({ id: 'pj-sav', entityId: 'pj', type: 'SAVINGS' }),
    )
    await seedPix(scene)
    await save(scene, debit('line-1', '2026-10-06', { accountId: 'pj-sav' }))
    await scene.sweep(TENANT)
    expect(
      (await scene.deps.transfers.findById(TENANT, 'pix:bill-1'))
        ?.fromAccountId,
    ).toBe('pj-sav')
  })

  it.each(['RAIL', 'STATEMENT'] as const)(
    'records a bill paid by %s',
    async paidBy => {
      const scene = await setup()
      await seedPix(scene, {}, { paidBy })
      await save(scene, debit('line-1'))
      expect((await scene.sweep(TENANT)).recorded).toBe(1)
    },
  )

  it('puts the transfer in the month of the statement, at the start of its day in Sao Paulo', async () => {
    const scene = await setup()
    await seedPix(
      scene,
      { createdAt: '2026-10-01T04:00:00Z' },
      { paidAt: new Date('2026-10-01T05:00:00Z') },
    )
    await save(scene, debit('line-1', '2026-10-01'))
    await scene.sweep(TENANT)
    const october = await scene.deps.transfers.list(TENANT, {
      from: new Date('2026-10-01T03:00:00.000Z'),
      to: new Date('2026-11-01T03:00:00.000Z'),
    })
    expect(october.map(row => row.id)).toEqual(['pix:bill-1'])
    expect(october[0]?.at).toEqual(new Date('2026-10-01T03:00:00.000Z'))
  })

  it('counts the paid day in Sao Paulo, so a late evening payment is still the day before', async () => {
    const paidLate = { paidAt: new Date('2026-10-01T02:00:00Z') }
    const edge = async (bookedOn: string) => {
      const scene = await setup()
      await seedPix(scene, { createdAt: '2026-09-29T15:00:00Z' }, paidLate)
      await save(scene, debit('line-1', bookedOn))
      return (await scene.sweep(TENANT)).recorded
    }
    expect(await edge('2026-10-02')).toBe(1)
    expect(await edge('2026-10-03')).toBe(0)
  })

  it.each([
    ['the day before the card was created', '2026-10-04', 0],
    ['the day the card was created', '2026-10-05', 1],
    ['the paid day', '2026-10-06', 1],
    ['two days after the paid day', '2026-10-08', 1],
    ['three days after the paid day', '2026-10-09', 0],
  ])('takes a line booked %s: %i', async (_name, bookedOn, recorded) => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1', bookedOn))
    expect((await scene.sweep(TENANT)).recorded).toBe(recorded)
  })

  it('prefers the line closest to the paid day over a lower id', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-a', '2026-10-07'), debit('line-b'))
    await scene.sweep(TENANT)
    expect(await groupOf(scene, 'line-b')).toBe('pix:bill-1')
    expect(await groupOf(scene, 'line-a')).toBeNull()
  })

  it('breaks a tie of distance by the lowest id', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(
      scene,
      debit('line-2', '2026-10-05'),
      debit('line-1', '2026-10-07'),
    )
    await scene.sweep(TENANT)
    expect(await groupOf(scene, 'line-1')).toBe('pix:bill-1')
    expect(await groupOf(scene, 'line-2')).toBeNull()
  })

  it.each([
    ['another amount', { amount: Money.of(-AMOUNT - 1) }],
    [
      'the same amount in another currency',
      { amount: Money.of(-AMOUNT, 'USD') },
    ],
    ['a credit of the same amount', { amount: Money.of(AMOUNT) }],
    ['a provisional line', { provisional: true }],
    ['a line of a personal account', { accountId: 'pf-chk' }],
    ['a line of a company card', { accountId: 'pj-card' }],
    ['a line of another transfer', { transferGroupId: 'hand-1' }],
  ])('does not take %s', async (_name, overrides) => {
    const scene = await setup()
    await scene.deps.accounts.save(
      account({ id: 'pj-card', entityId: 'pj', type: 'CREDIT_CARD' }),
    )
    await seedPix(scene)
    await save(scene, debit('line-1', '2026-10-06', overrides))
    expect((await scene.sweep(TENANT)).recorded).toBe(0)
    expect(await scene.deps.transfers.findById(TENANT, 'pix:bill-1')).toBeNull()
  })

  it('takes a line already linked to its own transfer', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(
      scene,
      debit('line-1', '2026-10-06', { transferGroupId: 'pix:bill-1' }),
    )
    await scene.sweep(TENANT)
    expect(
      (await scene.deps.transfers.findById(TENANT, 'pix:bill-1'))
        ?.fromAccountId,
    ).toBe('pj-chk')
  })

  it('reads the purpose actions of the last 60 days only', async () => {
    const run = async (createdDay: string) => {
      const scene = await setup()
      const next = addDays(createdDay, 1)
      await seedPix(
        scene,
        { createdAt: `${createdDay}T15:00:00Z` },
        { paidAt: new Date(`${next}T14:00:00Z`) },
      )
      await save(scene, debit('line-1', next))
      return (await scene.sweep(TENANT)).recorded
    }
    expect(await run('2026-08-12')).toBe(1)
    expect(await run('2026-08-10')).toBe(0)
  })

  it('ignores an action without a purpose and a tool that is not a Pix', async () => {
    const scene = await setup()
    await seedPix(scene, { purpose: null })
    await scene.deps.chat.saveAction({
      ...purposeAction({ billId: 'bill-2' }),
      tool: 'PAY_BILL',
    })
    await scene.deps.bills.save(paidBill('bill-2'))
    await save(scene, debit('line-1'), debit('line-2'))
    expect(await scene.sweep(TENANT)).toEqual({ recorded: 0, linked: 0 })
    expect(await everyTransfer(scene)).toEqual([])
  })

  it('records the transfer of an action that ended FAILED once its bill is paid later', async () => {
    const scene = await setup()
    await seedPix(scene, { status: 'FAILED' })
    await save(scene, debit('line-1'))
    expect((await scene.sweep(TENANT)).recorded).toBe(1)
  })

  it('passes over an action whose reserved bill does not exist yet', async () => {
    const scene = await setup()
    await scene.deps.chat.saveAction(purposeAction({ status: 'PENDING' }))
    await save(scene, debit('line-1'))
    expect(await scene.sweep(TENANT)).toEqual({ recorded: 0, linked: 0 })
  })
})

describe('criterion 6: no line, no record', () => {
  it('records nothing without a line, and once when the line arrives', async () => {
    const scene = await setup()
    await seedPix(scene)
    expect(await scene.sweep(TENANT)).toEqual({ recorded: 0, linked: 0 })
    expect(await everyTransfer(scene)).toEqual([])
    await save(scene, debit('line-1'))
    expect((await scene.sweep(TENANT)).recorded).toBe(1)
    expect((await scene.sweep(TENANT)).recorded).toBe(0)
    expect(await everyTransfer(scene)).toHaveLength(1)
  })

  it('never records a bill the user marked paid', async () => {
    const scene = await setup()
    await seedPix(scene, {}, { paidBy: 'USER' })
    await save(scene, debit('line-1'))
    expect((await scene.sweep(TENANT)).recorded).toBe(0)
    expect(await everyTransfer(scene)).toEqual([])
    expect(await groupOf(scene, 'line-1')).toBeNull()
  })

  it.each([
    'OPEN',
    'PROCESSING',
    'AWAITING_BANK_APPROVAL',
    'CANCELLED',
  ] as const)('never records a bill that is %s', async status => {
    const scene = await setup()
    await seedPix(scene, {}, { status, paidAt: null, paidBy: null })
    await save(scene, debit('line-1'))
    expect((await scene.sweep(TENANT)).recorded).toBe(0)
    expect(await everyTransfer(scene)).toEqual([])
  })
})

describe('criterion 8: the order inside one record', () => {
  it('claims the line, then saves the transfer, then audits it once', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1'))
    const claim = vi.spyOn(scene.deps.transactions, 'claimForTransfer')
    const saveTransfer = vi.spyOn(scene.deps.transfers, 'save')
    const audit = vi.spyOn(scene.deps.audit, 'recordOnce')
    await scene.sweep(TENANT)
    const first = (spy: { mock: { invocationCallOrder: number[] } }) =>
      spy.mock.invocationCallOrder[0] as number
    expect(claim).toHaveBeenCalledWith(TENANT, 'line-1', 'pix:bill-1')
    expect(first(claim)).toBeLessThan(first(saveTransfer))
    expect(first(saveTransfer)).toBeLessThan(first(audit))
    expect(recordedAudits(scene)).toEqual([
      expect.objectContaining({
        id: 'transfer.recorded:bill-1',
        tenantId: TENANT,
        actor: 'SYSTEM',
        action: 'transfer.recorded',
        subjectId: 'pix:bill-1',
        result: 'RECORDED',
      }),
    ])
  })

  it('finishes with the next sweep what a stop after the claim left out', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1'))
    vi.spyOn(scene.deps.transfers, 'save').mockRejectedValueOnce(
      new Error('process died'),
    )
    await expect(scene.sweep(TENANT)).rejects.toThrow()
    expect(await groupOf(scene, 'line-1')).toBe('pix:bill-1')
    expect(await scene.deps.transfers.findById(TENANT, 'pix:bill-1')).toBeNull()
    expect(recordedAudits(scene)).toEqual([])
    await scene.sweep(TENANT)
    expect(
      (await scene.deps.transfers.findById(TENANT, 'pix:bill-1'))
        ?.fromAccountId,
    ).toBe('pj-chk')
    expect(recordedAudits(scene)).toHaveLength(1)
    expect(await everyTransfer(scene)).toHaveLength(1)
  })

  it('writes the audit a stop after the save left out, once', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1'))
    vi.spyOn(scene.deps.audit, 'recordOnce').mockRejectedValueOnce(
      new Error('database down'),
    )
    await expect(scene.sweep(TENANT)).rejects.toThrow()
    expect(recordedAudits(scene)).toEqual([])
    await scene.sweep(TENANT)
    await scene.sweep(TENANT)
    expect(recordedAudits(scene)).toHaveLength(1)
    expect(await everyTransfer(scene)).toHaveLength(1)
  })

  it('saves nothing and audits nothing when the claim is lost', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1'))
    vi.spyOn(scene.deps.transactions, 'claimForTransfer').mockResolvedValue(
      false,
    )
    const saveTransfer = vi.spyOn(scene.deps.transfers, 'save')
    expect((await scene.sweep(TENANT)).recorded).toBe(0)
    expect(saveTransfer).not.toHaveBeenCalled()
    expect(recordedAudits(scene)).toEqual([])
    expect(await everyTransfer(scene)).toEqual([])
  })
})

describe('criterion 9: one transfer per bill and one line per transfer', () => {
  it('ends with one transfer, one link and one audit after two sweeps in a row', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1'))
    await scene.sweep(TENANT)
    const again = await scene.sweep(TENANT)
    expect(again.recorded).toBe(0)
    expect(await everyTransfer(scene)).toHaveLength(1)
    expect(recordedAudits(scene)).toHaveLength(1)
    expect(await groupOf(scene, 'line-1')).toBe('pix:bill-1')
  })

  it('ends with one transfer, one link and one audit after two sweeps at once', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1'))
    await Promise.all([scene.sweep(TENANT), scene.sweep(TENANT)])
    expect(await everyTransfer(scene)).toHaveLength(1)
    expect(recordedAudits(scene)).toHaveLength(1)
    expect(await groupOf(scene, 'line-1')).toBe('pix:bill-1')
  })

  async function twoEqualPix() {
    const scene = await setup()
    await seedPix(scene, { billId: 'bill-1' })
    await seedPix(scene, {
      billId: 'bill-2',
      createdAt: '2026-10-05T16:00:00Z',
    })
    return scene
  }

  it('gives two equal Pix of one day a different line each', async () => {
    const scene = await twoEqualPix()
    await save(scene, debit('line-a'), debit('line-b'))
    await scene.sweep(TENANT)
    expect((await everyTransfer(scene)).map(row => row.id).sort()).toEqual([
      'pix:bill-1',
      'pix:bill-2',
    ])
    expect(
      [await groupOf(scene, 'line-a'), await groupOf(scene, 'line-b')].sort(),
    ).toEqual(['pix:bill-1', 'pix:bill-2'])
  })

  it('keeps that when the sweeps run at once', async () => {
    const scene = await twoEqualPix()
    await save(scene, debit('line-a'), debit('line-b'))
    await Promise.all([scene.sweep(TENANT), scene.sweep(TENANT)])
    expect(await everyTransfer(scene)).toHaveLength(2)
    expect(recordedAudits(scene)).toHaveLength(2)
    expect(
      [await groupOf(scene, 'line-a'), await groupOf(scene, 'line-b')].sort(),
    ).toEqual(['pix:bill-1', 'pix:bill-2'])
  })

  it('records only one of two equal Pix when the statement shows one debit', async () => {
    const scene = await twoEqualPix()
    await save(scene, debit('line-a'))
    const result = await scene.sweep(TENANT)
    expect(result.recorded).toBe(1)
    expect(await everyTransfer(scene)).toHaveLength(1)
    await save(scene, debit('line-b'))
    expect((await scene.sweep(TENANT)).recorded).toBe(1)
    expect(await everyTransfer(scene)).toHaveLength(2)
  })
})

describe('criterion 10: a transfer recorded by hand wins', () => {
  const blocker = (overrides: Partial<InternalTransfer> = {}) =>
    handTransfer('hand-1', { fromAccountId: 'pj-sav', ...overrides })

  async function withSavings() {
    const scene = await setup()
    await scene.deps.accounts.save(
      account({ id: 'pj-sav', entityId: 'pj', type: 'SAVINGS' }),
    )
    await seedPix(scene)
    await save(scene, debit('line-1'))
    return scene
  }

  it.each([
    ['on the paid day', '2026-10-06T03:00:00.000Z'],
    ['two days before the paid day', '2026-10-04T03:00:00.000Z'],
    ['two days after the paid day', '2026-10-08T03:00:00.000Z'],
  ])('records nothing when a hand transfer sits %s', async (_name, at) => {
    const scene = await withSavings()
    await scene.deps.transfers.save(blocker({ at: new Date(at) }))
    expect((await scene.sweep(TENANT)).recorded).toBe(0)
    expect(await scene.deps.transfers.findById(TENANT, 'pix:bill-1')).toBeNull()
    expect(await groupOf(scene, 'line-1')).toBeNull()
  })

  it.each([
    [
      'three days from the paid day',
      { at: new Date('2026-10-09T03:00:00.000Z') },
    ],
    ['of another kind', { kind: 'PROFIT_DISTRIBUTION' as const }],
    ['of another amount', { amount: Money.of(AMOUNT + 1) }],
    ['made by an earlier record', { id: 'pix:bill-0' }],
  ])('does not count a transfer %s', async (_name, overrides) => {
    const scene = await withSavings()
    await scene.deps.transfers.save(blocker(overrides))
    expect((await scene.sweep(TENANT)).recorded).toBe(1)
  })

  it('lets one hand transfer block at most one of two equal bills', async () => {
    const scene = await withSavings()
    await seedPix(scene, {
      billId: 'bill-2',
      createdAt: '2026-10-05T16:00:00Z',
    })
    await save(scene, debit('line-2'))
    await scene.deps.transfers.save(blocker())
    expect((await scene.sweep(TENANT)).recorded).toBe(1)
    const pix = (await everyTransfer(scene)).filter(row =>
      row.id.startsWith('pix:'),
    )
    expect(pix).toHaveLength(1)
  })

  it('links the lines of the hand transfer first, so its line is not recorded again', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1'))
    await scene.deps.transfers.save(handTransfer('hand-1'))
    const result = await scene.sweep(TENANT)
    expect(result.recorded).toBe(0)
    expect(await groupOf(scene, 'line-1')).toBe('hand-1')
    expect(await scene.deps.transfers.findById(TENANT, 'pix:bill-1')).toBeNull()
  })

  it('does not block when the hand transfer already owns its own line', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(
      scene,
      debit('hand-line', '2026-10-06', { transferGroupId: 'hand-1' }),
      debit('line-1'),
    )
    await scene.deps.transfers.save(handTransfer('hand-1'))
    await scene.sweep(TENANT)
    expect(await groupOf(scene, 'line-1')).toBe('pix:bill-1')
    expect(
      await scene.deps.transfers.findById(TENANT, 'pix:bill-1'),
    ).not.toBeNull()
  })
})

describe('criterion 11: linking the late lines of a recorded transfer', () => {
  const at = (day: string) => new Date(`${day}T03:00:00.000Z`)

  async function withTransfer(overrides: Partial<InternalTransfer> = {}) {
    const scene = await setup()
    await scene.deps.transfers.save(
      handTransfer('hand-1', {
        amount: Money.of(100_000),
        at: at('2026-10-03'),
        ...overrides,
      }),
    )
    return scene
  }

  const out = (id: string, bookedOn = '2026-10-03', accountId = 'pj-chk') =>
    transaction({
      id,
      accountId,
      amount: Money.of(-100_000),
      bookedOn,
      description: 'Pix sent',
    })

  const into = (id: string, bookedOn = '2026-10-03', accountId = 'pf-chk') =>
    transaction({
      id,
      accountId,
      amount: Money.of(100_000),
      bookedOn,
      description: 'Pix received',
    })

  it('links the debit and the credit leg and counts both', async () => {
    const scene = await withTransfer()
    await save(scene, out('d1'), into('c1'))
    expect(await scene.sweep(TENANT)).toEqual({ recorded: 0, linked: 2 })
    expect(await groupOf(scene, 'd1')).toBe('hand-1')
    expect(await groupOf(scene, 'c1')).toBe('hand-1')
  })

  it('links a line that arrives later, once', async () => {
    const scene = await withTransfer()
    await save(scene, out('d1'))
    expect((await scene.sweep(TENANT)).linked).toBe(1)
    await save(scene, into('c1', '2026-10-04'))
    expect((await scene.sweep(TENANT)).linked).toBe(1)
    expect((await scene.sweep(TENANT)).linked).toBe(0)
  })

  it.each([
    ['two days before', '2026-10-01', 1],
    ['one day before', '2026-10-02', 1],
    ['the same day', '2026-10-03', 1],
    ['two days after', '2026-10-05', 1],
    ['three days before', '2026-09-30', 0],
    ['three days after', '2026-10-06', 0],
  ])('links a line booked %s: %i', async (_name, bookedOn, linked) => {
    const scene = await withTransfer()
    await save(scene, out('d1', bookedOn))
    expect((await scene.sweep(TENANT)).linked).toBe(linked)
  })

  it('takes the closest line, then the lowest id', async () => {
    const scene = await withTransfer()
    await save(
      scene,
      out('a', '2026-10-05'),
      out('b', '2026-10-04'),
      out('c', '2026-10-01'),
    )
    await scene.sweep(TENANT)
    expect(await groupOf(scene, 'b')).toBe('hand-1')
    expect(await groupOf(scene, 'a')).toBeNull()
    expect(await groupOf(scene, 'c')).toBeNull()
    const tie = await withTransfer()
    await save(tie, out('y', '2026-10-04'), out('x', '2026-10-02'))
    await tie.sweep(TENANT)
    expect(await groupOf(tie, 'x')).toBe('hand-1')
    expect(await groupOf(tie, 'y')).toBeNull()
  })

  it.each([
    ['no counterparty', null, 1],
    ['the company tax id', PJ_TAX_ID, 1],
    ['the personal tax id', PF_TAX_ID, 1],
    ['a stranger tax id', STRANGER, 0],
  ])('links a line with %s: %i', async (_name, counterparty, linked) => {
    const scene = await withTransfer()
    await save(scene, { ...out('d1'), counterparty })
    expect((await scene.sweep(TENANT)).linked).toBe(linked)
  })

  it.each([
    ['provisional', { provisional: true }],
    ['of another amount', { amount: Money.of(-100_001) }],
    ['of another currency', { amount: Money.of(-100_000, 'USD') }],
    ['a credit on the debit account', { amount: Money.of(100_000) }],
    ['on another account', { accountId: 'pf-chk' }],
    ['linked to another transfer', { transferGroupId: 'other' }],
  ])('does not link a line that is %s', async (_name, overrides) => {
    const scene = await withTransfer()
    await save(scene, { ...out('d1'), ...overrides })
    expect((await scene.sweep(TENANT)).linked).toBe(0)
    expect(await groupOf(scene, 'd1')).not.toBe('hand-1')
  })

  it('gives a leg that is linked already no second line', async () => {
    const scene = await withTransfer()
    await save(
      scene,
      { ...out('owned', '2026-10-07'), transferGroupId: 'hand-1' },
      out('late'),
    )
    expect((await scene.sweep(TENANT)).linked).toBe(0)
    expect(await groupOf(scene, 'late')).toBeNull()
  })

  it('looks for the linked line within 4 days only', async () => {
    const scene = await withTransfer()
    await save(
      scene,
      { ...out('owned', '2026-09-28'), transferGroupId: 'hand-1' },
      out('late'),
    )
    expect((await scene.sweep(TENANT)).linked).toBe(1)
    expect(await groupOf(scene, 'late')).toBe('hand-1')
  })

  it('leaves the other leg free when one leg is linked', async () => {
    const scene = await withTransfer()
    await save(
      scene,
      { ...out('owned'), transferGroupId: 'hand-1' },
      into('c1'),
    )
    expect((await scene.sweep(TENANT)).linked).toBe(1)
    expect(await groupOf(scene, 'c1')).toBe('hand-1')
  })

  it('gives each of two equal transfers its own line', async () => {
    const scene = await withTransfer()
    await scene.deps.transfers.save(
      handTransfer('hand-2', {
        amount: Money.of(100_000),
        at: at('2026-10-03'),
      }),
    )
    await save(scene, out('d1'), out('d2'))
    expect((await scene.sweep(TENANT)).linked).toBe(2)
    expect(
      [await groupOf(scene, 'd1'), await groupOf(scene, 'd2')].sort(),
    ).toEqual(['hand-1', 'hand-2'])
  })

  it('reads the transfers of the last 30 days only', async () => {
    const scene = await setup()
    await scene.deps.transfers.save(
      handTransfer('old', { amount: Money.of(100_000), at: at('2026-09-09') }),
    )
    await scene.deps.transfers.save(
      handTransfer('recent', {
        amount: Money.of(100_000),
        at: at('2026-09-11'),
      }),
    )
    await save(scene, out('d-old', '2026-09-09'), out('d-recent', '2026-09-11'))
    expect((await scene.sweep(TENANT)).linked).toBe(1)
    expect(await groupOf(scene, 'd-recent')).toBe('recent')
    expect(await groupOf(scene, 'd-old')).toBeNull()
  })
})

describe('criterion 12: the credit leg of a record', () => {
  it('links the credit line in the same sweep that records the transfer', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1'), credit('credit-1'))
    await scene.sweep(TENANT)
    expect(await groupOf(scene, 'line-1')).toBe('pix:bill-1')
    expect(await groupOf(scene, 'credit-1')).toBe('pix:bill-1')
  })

  it('links a credit line that arrives in a later sweep', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1'))
    await scene.sweep(TENANT)
    expect(await groupOf(scene, 'line-1')).toBe('pix:bill-1')
    await save(scene, credit('credit-1', '2026-10-07'))
    await scene.sweep(TENANT)
    expect(await groupOf(scene, 'credit-1')).toBe('pix:bill-1')
  })

  it('leaves a credit of another account and a stranger credit alone', async () => {
    const scene = await setup()
    await scene.deps.accounts.save(account({ id: 'pf-other', entityId: 'pf' }))
    await seedPix(scene)
    await save(
      scene,
      debit('line-1'),
      credit('elsewhere', '2026-10-06', 'pf-other'),
      { ...credit('stranger'), counterparty: STRANGER },
    )
    await scene.sweep(TENANT)
    expect(await groupOf(scene, 'elsewhere')).toBeNull()
    expect(await groupOf(scene, 'stranger')).toBeNull()
  })
})

describe('criterion 13: one failing bill does not stop the rest', () => {
  it('records the others, then throws', async () => {
    const scene = await setup()
    await seedPix(scene, { billId: 'bill-1' })
    await seedPix(scene, {
      billId: 'bill-2',
      createdAt: '2026-10-05T16:00:00Z',
    })
    await save(scene, debit('line-a'), debit('line-b'))
    const find = scene.deps.bills.findById.bind(scene.deps.bills)
    vi.spyOn(scene.deps.bills, 'findById').mockImplementation(
      async (tenantId, id) => {
        if (id === 'bill-1') {
          throw new Error('database down')
        }
        return find(tenantId, id)
      },
    )
    await expect(scene.sweep(TENANT)).rejects.toThrow()
    expect(await scene.deps.transfers.findById(TENANT, 'pix:bill-1')).toBeNull()
    expect(
      await scene.deps.transfers.findById(TENANT, 'pix:bill-2'),
    ).not.toBeNull()
    expect(recordedAudits(scene)).toHaveLength(1)
  })

  it('resolves when every bill goes through', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1'))
    await expect(scene.sweep(TENANT)).resolves.toMatchObject({ recorded: 1 })
  })
})

describe('criterion 14: the monthly close after a pro-labore Pix', () => {
  const COMPETENCE = '2026-11'
  const DAS_CODE = `858600000118250${'0328'}${'0'.repeat(25)}`
  const DARF_CODE = `858100000104002${'0385'}${'0'.repeat(25)}`
  const NET = 496_000

  async function closeScene() {
    const deps = fullDeps()
    deps.clock.set(new Date('2026-12-10T12:00:00Z'))
    await deps.accounts.save(
      account({ id: 'pj-chk', entityId: 'pj', balance: Money.of(1_000_000) }),
    )
    await deps.accounts.save(account({ id: 'pf-chk', entityId: 'pf' }))
    await makePayroll(deps).save(TENANT, COMPETENCE, {
      proLaboreCents: 600_000,
      salariesCents: 0,
      fgtsCents: 0,
    })
    await deps.bills.save(
      bill({
        id: 'das',
        entityId: 'pj',
        kind: 'TAX_BARCODE',
        code: DAS_CODE,
        amount: Money.of(118_250),
        dueDate: '2026-12-21',
      }),
    )
    await deps.bills.save(
      bill({
        id: 'darf',
        entityId: 'pj',
        kind: 'TAX_BARCODE',
        code: DARF_CODE,
        amount: Money.of(104_002),
        dueDate: '2026-12-18',
      }),
    )
    return deps
  }

  it('keeps the distribution where it was and leaves nothing of the pro-labore to send', async () => {
    const deps = await closeScene()
    const close = makeMonthlyClose(deps)
    const before = await close(TENANT, COMPETENCE)
    expect(before.steps[0]?.left.cents).toBe(NET)

    await deps.chat.saveAction(
      purposeAction({ createdAt: '2026-12-09T15:00:00Z' }),
    )
    await deps.bills.save(
      paidBill('bill-1', { paidAt: new Date('2026-12-09T16:00:00Z') }),
    )
    await deps.accounts.save(
      account({
        id: 'pj-chk',
        entityId: 'pj',
        balance: Money.of(1_000_000 - NET),
      }),
    )
    await deps.transactions.save(debit('line-1', '2026-12-09'))
    await makeTransferSweep(deps)(TENANT)

    const after = await close(TENANT, COMPETENCE)
    expect(after.steps[1]?.left).toEqual(before.steps[1]?.left)
    expect(after.steps[0]?.left.cents).toBe(0)
    expect(after.steps[0]?.recorded.cents).toBe(NET)
  })
})

describe('the line the record rests on', () => {
  it('dates the transfer by the line, not by the payment', async () => {
    const scene = await setup()
    await seedPix(
      scene,
      { createdAt: '2026-09-30T14:00:00Z' },
      { paidAt: new Date('2026-09-30T15:00:00Z') },
    )
    await save(scene, debit('line-1', '2026-10-01'))
    await scene.sweep(TENANT)
    expect(
      (await scene.deps.transfers.findById(TENANT, 'pix:bill-1'))?.at,
    ).toEqual(new Date('2026-10-01T03:00:00.000Z'))
  })

  it.each([
    ['a stranger', STRANGER, 0],
    ['the company itself', PJ_TAX_ID, 0],
    ['the owner', PF_TAX_ID, 1],
  ])('with %s as counterparty records %i', async (_name, taxId, recorded) => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1', '2026-10-06', { counterparty: taxId }))
    expect((await scene.sweep(TENANT)).recorded).toBe(recorded)
  })

  it('links a hand transfer before recording, even outside the blocking days', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1', '2026-10-08'))
    await scene.deps.transfers.save(
      handTransfer('hand-1', { at: new Date('2026-10-09T03:00:00.000Z') }),
    )
    expect((await scene.sweep(TENANT)).recorded).toBe(0)
    expect(await groupOf(scene, 'line-1')).toBe('hand-1')
  })

  it('resumes the line it claimed, past a closer one and a hand transfer', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(
      scene,
      debit('line-0', '2026-10-06', { counterparty: PF_TAX_ID }),
      debit('line-1', '2026-10-07', { transferGroupId: 'pix:bill-1' }),
    )
    await scene.deps.accounts.save(
      account({ id: 'pj-sav', entityId: 'pj', type: 'SAVINGS' }),
    )
    await scene.deps.transfers.save(
      handTransfer('hand-1', { fromAccountId: 'pj-sav' }),
    )
    expect((await scene.sweep(TENANT)).recorded).toBe(1)
    expect(await groupOf(scene, 'line-0')).toBeNull()
    expect(
      (await scene.deps.transfers.findById(TENANT, 'pix:bill-1'))?.at,
    ).toEqual(new Date('2026-10-07T03:00:00.000Z'))
  })
})

describe('recording by hand after the sweep', () => {
  const byHand = (scene: Scene) =>
    makeRecordTransfer(scene.deps)(TENANT, {
      kind: 'PRO_LABORE',
      amountCents: AMOUNT,
      fromAccountId: 'pj-chk',
      toAccountId: 'pf-chk',
      at: '2026-10-07T12:00:00.000Z',
      rail: 'PIX',
    })

  it('is refused while the only debit belongs to the recorded Pix', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1'))
    await scene.sweep(TENANT)
    await expect(byHand(scene)).rejects.toThrow(ConflictError)
    expect(await everyTransfer(scene)).toHaveLength(1)
  })

  it('is refused when the only free debit of the amount paid someone else', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(
      scene,
      debit('line-1'),
      debit('supplier', '2026-10-06', { counterparty: STRANGER }),
    )
    await scene.sweep(TENANT)
    await expect(byHand(scene)).rejects.toThrow(ConflictError)
    expect(await groupOf(scene, 'supplier')).toBeNull()
  })

  it('is taken when another debit of the same amount is free', async () => {
    const scene = await setup()
    await seedPix(scene)
    await save(scene, debit('line-1'))
    await scene.sweep(TENANT)
    await save(scene, debit('line-2', '2026-10-07'))
    const view = await byHand(scene)
    expect(await groupOf(scene, 'line-2')).toBe(view.id)
  })
})
