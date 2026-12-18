import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createAccount,
  createBill,
  createTransaction,
  markBillPaid,
  Money,
} from '@cashdeck/domain'
import { getContainer, resetContainer } from '@/server/container'

const AMOUNT = 470_500

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-10T12:00:00Z'))
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  resetContainer()
})

const tenant = () => getContainer().env.CASHDECK_TENANT_ID

async function seedPaidPurposePix() {
  const { deps } = getContainer()
  const tenantId = tenant()
  const account = (id: string, entityId: string) =>
    createAccount({
      id,
      tenantId,
      entityId,
      institutionId: 'inst',
      name: id,
      type: 'CHECKING',
      origin: 'MANUAL',
      balance: Money.of(0),
    })
  await deps.accounts.save(account('pj-chk', 'company'))
  await deps.accounts.save(account('pf-chk', 'personal'))
  await deps.chat.saveAction({
    id: 'sess-1.req-00000001',
    tenantId,
    threadId: 'sess-1.req-00000001',
    messageId: 'sess-1.req-00000001',
    tool: 'SEND_PIX',
    status: 'CONFIRMED',
    entity: 'PJ',
    needsEntity: false,
    target: {
      contactId: 'contact-1',
      amountCents: String(AMOUNT),
      purpose: 'PRO_LABORE',
      toAccountId: 'pf-chk',
      billId: 'bill-1',
    },
    details: {
      payee: null,
      amount: null,
      dueDate: null,
      fileName: null,
      pattern: null,
      category: null,
      payer: null,
      pixKey: null,
      pixKeyType: null,
      contactHandle: null,
      newContact: null,
      recipient: null,
    },
    result: null,
    error: null,
    createdAt: new Date('2026-10-05T15:00:00Z'),
    resolvedAt: null,
  })
  await deps.bills.save(
    markBillPaid(
      createBill({
        id: 'bill-1',
        tenantId,
        entityId: 'company',
        kind: 'PIX_KEY',
        source: 'CHAT',
        payee: 'Personal Holder',
        amount: Money.of(AMOUNT),
        dueDate: '2026-10-05',
        code: 'holder@example.com',
        createdAt: new Date('2026-10-05T15:00:00Z'),
      }),
      'RAIL',
      new Date('2026-10-06T14:00:00Z'),
    ),
  )
  await deps.transactions.save(
    createTransaction({
      id: 'line-1',
      tenantId,
      accountId: 'pj-chk',
      amount: Money.of(-AMOUNT),
      bookedOn: '2026-10-06',
      description: 'Pix sent',
    }),
  )
}

describe('the transfer sweep in the container', () => {
  it('runs after a preview sync', async () => {
    await seedPaidPurposePix()
    await getContainer().previewFeed.sync(tenant())
    const { deps } = getContainer()
    expect(await deps.transfers.findById(tenant(), 'pix:bill-1')).toMatchObject(
      {
        kind: 'PRO_LABORE',
        fromAccountId: 'pj-chk',
        toAccountId: 'pf-chk',
      },
    )
  })

  it('runs after a sync of every connection', async () => {
    await seedPaidPurposePix()
    await getContainer().openFinance.syncAll(tenant())
    const { deps } = getContainer()
    expect(await deps.transfers.findById(tenant(), 'pix:bill-1')).not.toBeNull()
    expect(
      (await deps.transactions.findById(tenant(), 'line-1'))?.transferGroupId,
    ).toBe('pix:bill-1')
  })

  it('warns and still answers when the sweep fails after a preview sync', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { deps, previewFeed } = getContainer()
    vi.spyOn(deps.chat, 'listActionsByTool').mockRejectedValue(
      new Error('database down'),
    )
    await expect(previewFeed.sync(tenant())).resolves.toBeDefined()
    expect(JSON.stringify(warn.mock.calls)).toContain('database down')
  })

  it('warns and still answers when the sweep fails after a full sync', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { deps, openFinance } = getContainer()
    vi.spyOn(deps.chat, 'listActionsByTool').mockRejectedValue(
      new Error('database down'),
    )
    await expect(openFinance.syncAll(tenant())).resolves.toBeDefined()
    expect(JSON.stringify(warn.mock.calls)).toContain('database down')
  })
})
