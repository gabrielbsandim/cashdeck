import { Prisma, type PrismaClient } from '@prisma/client'
import { describe, expect, it, vi } from 'vitest'
import { type ChatAction } from '@cashdeck/application'
import { createCategoryRule } from '@cashdeck/domain'
import {
  PrismaCategoryRepository,
  PrismaChatRepository,
  PrismaPixContactRepository,
} from '@/repositories/prisma-insights'

const TENANT = 't1'
const NOW = new Date('2026-10-08T12:00:00.000Z')

const DELEGATES = [
  'category',
  'categoryRule',
  'chatThread',
  'chatMessage',
  'chatAttachment',
  'chatAction',
  'pixContact',
] as const
const METHODS = [
  'upsert',
  'findFirst',
  'findMany',
  'create',
  'deleteMany',
  'updateMany',
] as const

type Delegate = Record<(typeof METHODS)[number], ReturnType<typeof vi.fn>>

function mockClient() {
  const db = Object.fromEntries(
    DELEGATES.map(name => [
      name,
      Object.fromEntries(METHODS.map(method => [method, vi.fn()])),
    ]),
  ) as Record<(typeof DELEGATES)[number], Delegate>
  const client = db as unknown as PrismaClient
  return {
    db,
    categories: new PrismaCategoryRepository(client),
    chat: new PrismaChatRepository(client),
    contacts: new PrismaPixContactRepository(client),
  }
}

const category = {
  id: 'c1',
  tenantId: TENANT,
  key: 'fuel',
  name: 'Fuel',
  parentId: null,
  icon: 'fuel',
}

describe('PrismaCategoryRepository', () => {
  it('stores categories and rules per tenant', async () => {
    const { db, categories } = mockClient()
    db.category.findMany.mockResolvedValueOnce([category])
    expect(await categories.list(TENANT)).toEqual([category])
    expect(db.category.findMany.mock.calls[0]?.[0]).toEqual({
      where: { tenantId: TENANT },
      orderBy: { name: 'asc' },
    })
    db.category.findFirst.mockResolvedValueOnce(null)
    expect(await categories.findById(TENANT, 'x')).toBeNull()
    await categories.save(category)
    expect(db.category.upsert.mock.calls[0]?.[0]).toEqual({
      where: { id: 'c1' },
      create: category,
      update: category,
    })
    const rule = createCategoryRule({
      id: 'r1',
      tenantId: TENANT,
      entityId: 'pf',
      pattern: 'Posto Azul',
      categoryId: 'c1',
      createdAt: NOW,
    })
    const credit = { ...rule, id: 'r2', direction: 'IN' }
    db.categoryRule.findMany.mockResolvedValueOnce([
      rule,
      credit,
      { ...rule, id: 'r3', direction: 'SIDEWAYS' },
    ])
    expect(await categories.listRules(TENANT)).toEqual([
      rule,
      credit,
      { ...rule, id: 'r3', direction: null },
    ])
    await categories.saveRule(rule)
    expect(db.categoryRule.upsert.mock.calls[0]?.[0].create).toEqual(rule)
    await categories.deleteRule(TENANT, 'r1')
    expect(db.categoryRule.deleteMany.mock.calls[0]?.[0]).toEqual({
      where: { tenantId: TENANT, id: 'r1' },
    })
  })
})

const thread = {
  id: 'th1',
  tenantId: TENANT,
  scope: 'PF' as const,
  title: null,
  createdAt: NOW,
  updatedAt: NOW,
}

const message = {
  id: 'm1',
  tenantId: TENANT,
  threadId: 'th1',
  role: 'assistant' as const,
  content: 'Hi',
  notice: null,
  tools: [{ name: 'list_bills', arguments: {}, ok: true }],
  createdAt: NOW,
}

const messageRow = {
  ...message,
  tools: undefined,
  toolCalls: message.tools,
}

const action: ChatAction = {
  id: 'a1',
  tenantId: TENANT,
  threadId: 'th1',
  messageId: 'm1',
  tool: 'PAY_BILL',
  status: 'PENDING',
  entity: 'PF',
  needsEntity: false,
  target: { billId: 'b1' },
  details: {
    payee: 'Energy',
    amount: { cents: 100, currency: 'BRL' },
    dueDate: '2026-10-20',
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
  createdAt: NOW,
  resolvedAt: null,
}

describe('PrismaChatRepository', () => {
  it('stores threads and pages them by activity', async () => {
    const { db, chat } = mockClient()
    await chat.saveThread(thread)
    expect(db.chatThread.upsert.mock.calls[0]?.[0].create).toEqual(thread)
    db.chatThread.findFirst
      .mockResolvedValueOnce(thread)
      .mockResolvedValueOnce(null)
    expect(await chat.findThread(TENANT, 'th1')).toEqual(thread)
    expect(await chat.findThread(TENANT, 'x')).toBeNull()
    db.chatThread.findMany.mockResolvedValueOnce([
      thread,
      { ...thread, id: 'th2' },
    ])
    const page = await chat.listThreads(TENANT, { limit: 1 })
    expect(page).toEqual({ items: [thread], nextCursor: '1' })
    expect(db.chatThread.findMany.mock.calls[0]?.[0]).toMatchObject({
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      skip: 0,
      take: 2,
    })
  })

  it('stores messages with their tool trace, oldest first', async () => {
    const { db, chat } = mockClient()
    await chat.saveMessage(message)
    expect(db.chatMessage.upsert.mock.calls[0]?.[0].create).toEqual({
      id: 'm1',
      tenantId: TENANT,
      threadId: 'th1',
      role: 'assistant',
      content: 'Hi',
      notice: null,
      toolCalls: message.tools,
      createdAt: NOW,
    })
    db.chatMessage.findMany.mockResolvedValueOnce([messageRow])
    const page = await chat.listMessages(TENANT, 'th1', {
      cursor: '2',
      limit: 5,
    })
    expect(page).toEqual({ items: [message], nextCursor: null })
    expect(db.chatMessage.findMany.mock.calls[0]?.[0].skip).toBe(2)
    db.chatMessage.findMany.mockResolvedValueOnce([
      { ...messageRow, id: 'm2', toolCalls: null },
      messageRow,
    ])
    const recent = await chat.recentMessages(TENANT, 'th1', 2)
    expect(recent.map(m => [m.id, m.tools.length])).toEqual([
      ['m1', 1],
      ['m2', 0],
    ])
  })

  it('stores attachments and actions', async () => {
    const { db, chat } = mockClient()
    const attachment = {
      id: 'f1',
      tenantId: TENANT,
      threadId: 'th1',
      messageId: 'm1',
      fileName: 'bill.pdf',
      mimeType: 'application/pdf',
      size: 2,
      createdAt: NOW,
      bytes: new Uint8Array([1, 2]),
    }
    await chat.saveAttachment(attachment)
    expect(db.chatAttachment.create.mock.calls[0]?.[0].data.fileName).toBe(
      'bill.pdf',
    )
    db.chatAttachment.findFirst
      .mockResolvedValueOnce({ ...attachment, bytes: Buffer.from([1, 2]) })
      .mockResolvedValueOnce(null)
    expect((await chat.findAttachment(TENANT, 'f1'))?.bytes).toEqual(
      new Uint8Array([1, 2]),
    )
    expect(await chat.findAttachment(TENANT, 'x')).toBeNull()
    db.chatAttachment.findMany.mockResolvedValueOnce([])
    expect(await chat.listAttachments(TENANT, 'th1')).toEqual([])
    expect(
      db.chatAttachment.findMany.mock.calls[0]?.[0].select.bytes,
    ).toBeUndefined()

    await chat.saveAction(action)
    expect(
      db.chatAction.upsert.mock.calls[0]?.[0].create.result,
    ).toBeUndefined()
    const done = {
      ...action,
      status: 'CONFIRMED' as const,
      result: {
        billId: 'b1',
        invoiceId: null,
        ruleId: null,
        updated: null,
        contactId: null,
        billStatus: 'ASSISTED' as const,
      },
    }
    await chat.saveAction(done)
    expect(db.chatAction.upsert.mock.calls[1]?.[0].update.result).toEqual(
      done.result,
    )
    db.chatAction.findFirst
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce(null)
    expect(await chat.findAction(TENANT, 'a1')).toEqual(action)
    expect(await chat.findAction(TENANT, 'x')).toBeNull()
    db.chatAction.findMany.mockResolvedValueOnce([done])
    expect(await chat.listActions(TENANT, 'th1')).toEqual([done])
    db.chatAction.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 })
    expect(await chat.claimPending(TENANT, 'a1', 'PF')).toBe(true)
    expect(await chat.claimPending(TENANT, 'a1', 'PF')).toBe(false)
    expect(db.chatAction.updateMany.mock.calls[0]?.[0]).toEqual({
      where: { tenantId: TENANT, id: 'a1', status: 'PENDING' },
      data: { status: 'CONFIRMED', entity: 'PF' },
    })
  })
})

describe('PrismaChatRepository.listActionsByTool', () => {
  it('criterion 15: filters by tenant, tool and creation date, oldest first', async () => {
    const { db, chat } = mockClient()
    const row = {
      id: 'a1',
      tenantId: TENANT,
      threadId: 'th1',
      messageId: 'm1',
      tool: 'SEND_PIX',
      status: 'CONFIRMED',
      entity: 'PJ',
      needsEntity: false,
      target: { billId: 'b1' },
      details: {},
      result: null,
      error: null,
      createdAt: NOW,
      resolvedAt: null,
    }
    db.chatAction.findMany.mockResolvedValueOnce([row])
    const since = new Date('2026-08-09T12:00:00.000Z')
    const found = await chat.listActionsByTool(TENANT, 'SEND_PIX', since)
    expect(found.map(action => action.id)).toEqual(['a1'])
    expect(found[0]?.target).toEqual({ billId: 'b1' })
    expect(db.chatAction.findMany.mock.calls[0]?.[0]).toEqual({
      where: { tenantId: TENANT, tool: 'SEND_PIX', createdAt: { gte: since } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
  })

  it('criterion 15: answers an empty list when nothing matches', async () => {
    const { db, chat } = mockClient()
    db.chatAction.findMany.mockResolvedValueOnce([])
    expect(await chat.listActionsByTool(TENANT, 'SEND_PIX', NOW)).toEqual([])
  })
})

describe('PrismaChatRepository edits', () => {
  it('finds one message and deletes messages with their files', async () => {
    const { db, chat } = mockClient()
    db.chatMessage.findFirst
      .mockResolvedValueOnce(messageRow)
      .mockResolvedValueOnce(null)
    expect(await chat.findMessage(TENANT, 'm1')).toEqual(message)
    expect(await chat.findMessage(TENANT, 'x')).toBeNull()
    await chat.deleteMessages(TENANT, 'th1', ['m1', 'm2'])
    expect(db.chatAttachment.deleteMany.mock.calls[0]?.[0]).toEqual({
      where: {
        tenantId: TENANT,
        threadId: 'th1',
        messageId: { in: ['m1', 'm2'] },
      },
    })
    expect(db.chatMessage.deleteMany.mock.calls[0]?.[0]).toEqual({
      where: { tenantId: TENANT, threadId: 'th1', id: { in: ['m1', 'm2'] } },
    })
  })
})

describe('PrismaPixContactRepository', () => {
  const contact = {
    id: 'p1',
    tenantId: TENANT,
    name: 'Ana',
    handle: 'ana',
    pixKey: 'ana@example.com',
    pixKeyType: 'EMAIL' as const,
    timesPaid: 0,
    lastPaidAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  }

  it('stores contacts per tenant', async () => {
    const { db, contacts } = mockClient()
    db.pixContact.findMany.mockResolvedValueOnce([contact])
    expect(await contacts.list(TENANT)).toEqual([contact])
    expect(db.pixContact.findMany.mock.calls[0]?.[0]).toEqual({
      where: { tenantId: TENANT },
      orderBy: { name: 'asc' },
    })
    db.pixContact.findFirst
      .mockResolvedValueOnce(contact)
      .mockResolvedValueOnce(null)
    expect(await contacts.findById(TENANT, 'p1')).toEqual(contact)
    expect(await contacts.findById(TENANT, 'x')).toBeNull()
    await contacts.save(contact)
    expect(db.pixContact.upsert.mock.calls[0]?.[0]).toEqual({
      where: { id: 'p1' },
      create: contact,
      update: contact,
    })
    await contacts.delete(TENANT, 'p1')
    expect(db.pixContact.deleteMany.mock.calls[0]?.[0]).toEqual({
      where: { tenantId: TENANT, id: 'p1' },
    })
  })
})

type StoredRow = { id: string; status: string; [key: string]: unknown }

// A chatAction table that enforces the primary key, whichever write the
// repository picks to insert-if-absent.
function uniqueActionTable() {
  const rows = new Map<string, StoredRow>()
  let failure: Error | null = null
  const guard = () => {
    if (failure) {
      const error = failure
      failure = null
      throw error
    }
  }
  const duplicate = () =>
    new Prisma.PrismaClientKnownRequestError('duplicate', {
      code: 'P2002',
      clientVersion: 'test',
    })
  const delegate = {
    create: vi.fn(async ({ data }: { data: StoredRow }) => {
      guard()
      if (rows.has(data.id)) {
        throw duplicate()
      }
      rows.set(data.id, data)
      return data
    }),
    createMany: vi.fn(
      async ({
        data,
        skipDuplicates,
      }: {
        data: StoredRow[]
        skipDuplicates?: boolean
      }) => {
        guard()
        const fresh = data.filter(row => !rows.has(row.id))
        if (fresh.length < data.length && !skipDuplicates) {
          throw duplicate()
        }
        fresh.forEach(row => rows.set(row.id, row))
        return { count: fresh.length }
      },
    ),
    upsert: vi.fn(
      async ({
        where,
        create,
        update,
      }: {
        where: { id: string }
        create: StoredRow
        update: Partial<StoredRow>
      }) => {
        guard()
        const current = rows.get(where.id)
        const next = current ? { ...current, ...update } : create
        rows.set(where.id, next)
        return next
      },
    ),
    findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
      return rows.get(where.id) ?? null
    }),
  }
  const chat = new PrismaChatRepository({
    chatAction: delegate,
  } as unknown as PrismaClient)
  return {
    chat,
    rows,
    failNext: (error: Error) => {
      failure = error
    },
  }
}

describe('PrismaChatRepository addAction', () => {
  it('inserts a new action and answers true', async () => {
    const { chat, rows } = uniqueActionTable()
    expect(await chat.addAction(action)).toBe(true)
    expect(rows.get('a1')).toMatchObject({ id: 'a1', status: 'PENDING' })
  })

  it('answers false and keeps the stored action when the id exists', async () => {
    const { chat, rows } = uniqueActionTable()
    await chat.addAction(action)
    rows.set('a1', { ...rows.get('a1'), status: 'CONFIRMED' } as StoredRow)
    expect(await chat.addAction(action)).toBe(false)
    expect(rows.get('a1')?.status).toBe('CONFIRMED')
    expect(rows.size).toBe(1)
  })

  it('does not swallow a failure that is not a duplicate', async () => {
    const { chat, failNext } = uniqueActionTable()
    failNext(new Error('offline'))
    await expect(chat.addAction(action)).rejects.toThrow('offline')
  })
})
