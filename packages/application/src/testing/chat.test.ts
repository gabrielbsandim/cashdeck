import { describe, expect, it } from 'vitest'
import { type ChatAction, EMPTY_DETAILS } from '@/ports/chat'
import { InMemoryChatRepository } from '@/testing/chat'
import { TENANT } from '@/testing/scenario.test-helpers'

const action = (
  id: string,
  at: string,
  overrides: Partial<ChatAction> = {},
): ChatAction => ({
  id,
  tenantId: TENANT,
  threadId: id,
  messageId: id,
  tool: 'SEND_PIX',
  status: 'CONFIRMED',
  entity: 'PJ',
  needsEntity: false,
  target: {},
  details: EMPTY_DETAILS,
  result: null,
  error: null,
  createdAt: new Date(at),
  resolvedAt: null,
  ...overrides,
})

describe('InMemoryChatRepository.listActionsByTool', () => {
  const since = new Date('2026-10-05T00:00:00.000Z')

  it('lists the actions of one tool from the instant on, oldest first', async () => {
    const repo = new InMemoryChatRepository()
    await repo.saveAction(action('late', '2026-10-07T00:00:00Z'))
    await repo.saveAction(action('early', '2026-10-06T00:00:00Z'))
    await repo.saveAction(action('edge', '2026-10-05T00:00:00Z'))
    const found = await repo.listActionsByTool(TENANT, 'SEND_PIX', since)
    expect(found.map(row => row.id)).toEqual(['edge', 'early', 'late'])
  })

  it('leaves out an action created before the instant', async () => {
    const repo = new InMemoryChatRepository()
    await repo.saveAction(action('old', '2026-10-04T23:59:59.999Z'))
    expect(await repo.listActionsByTool(TENANT, 'SEND_PIX', since)).toEqual([])
  })

  it('leaves out another tool and another tenant', async () => {
    const repo = new InMemoryChatRepository()
    await repo.saveAction(
      action('bill', '2026-10-06T00:00:00Z', { tool: 'PAY_BILL' }),
    )
    await repo.saveAction(
      action('foreign', '2026-10-06T00:00:00Z', { tenantId: 'other' }),
    )
    await repo.saveAction(action('mine', '2026-10-06T00:00:00Z'))
    const found = await repo.listActionsByTool(TENANT, 'SEND_PIX', since)
    expect(found.map(row => row.id)).toEqual(['mine'])
  })

  it('keeps any status and orders equal instants by id', async () => {
    const repo = new InMemoryChatRepository()
    await repo.saveAction(
      action('b', '2026-10-06T00:00:00Z', { status: 'FAILED' }),
    )
    await repo.saveAction(
      action('a', '2026-10-06T00:00:00Z', { status: 'PENDING' }),
    )
    const found = await repo.listActionsByTool(TENANT, 'SEND_PIX', since)
    expect(found.map(row => row.id)).toEqual(['a', 'b'])
  })
})
