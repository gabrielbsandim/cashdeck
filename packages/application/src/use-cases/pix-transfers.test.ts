import { describe, expect, it, vi } from 'vitest'
import { sendPixSchema } from '@/dtos/pix-contacts'
import { ConflictError } from '@/errors/errors'
import { type Actor } from '@/ports/repositories'
import { fullDeps } from '@/testing/deps.test-helpers'
import { FakePaymentRail, FakeRecipientDirectory } from '@/testing/providers'
import { TENANT } from '@/testing/scenario.test-helpers'
import { makeRequestConfirmations } from '@/use-cases/request-confirmations'
import { type Deps } from '@/use-cases/deps'
import { makePixTransfers, TURN_MS } from '@/use-cases/pix-transfers'

const USER: Actor = { kind: 'USER', id: null, requestId: null }

const OWNER = {
  name: 'Ana Exemplo',
  taxId: '***.456.789-**',
  bank: 'Banco Exemplo',
}

function setup() {
  const rail = new FakePaymentRail('ASAAS')
  const deps = fullDeps({
    rails: [rail],
    recipientDirectory: new FakeRecipientDirectory({
      'ana@example.com': OWNER,
      'down@example.com': new Error('directory down'),
    }),
  })
  return { deps, rail, transfers: makePixTransfers(deps) }
}

describe('pix transfers', () => {
  it('names who a key pays before sending, from the payer entity', async () => {
    const { deps, transfers } = setup()
    const fresh = await transfers.preview(TENANT, {
      name: 'Ana',
      pixKey: 'ana@example.com',
      entity: 'PJ',
    })
    expect(fresh).toEqual({
      contact: {
        id: null,
        name: 'Ana',
        handle: 'ana',
        pixKey: 'ana@example.com',
        pixKeyType: 'EMAIL',
        isNew: true,
      },
      recipient: { ...OWNER, verified: true },
    })
    expect(deps.recipientDirectory.lookups[0]?.scope).toEqual({
      tenantId: TENANT,
      entityId: 'pj',
    })
    const saved = await deps.pixContacts.list(TENANT)
    expect(saved).toEqual([])
    const down = await transfers.preview(TENANT, {
      name: 'Bia',
      pixKey: 'down@example.com',
      entity: 'PF',
    })
    expect(down.recipient).toEqual({
      name: 'Bia',
      taxId: null,
      bank: null,
      verified: false,
    })
  })

  it('pays now, saves the contact and pays it again by id', async () => {
    const { deps, transfers } = setup()
    const first = await transfers.send(
      TENANT,
      sendPixSchema.parse({
        name: 'Ana',
        pixKey: 'ana@example.com',
        amountCents: 2050,
        entity: 'PF',
      }),
      USER,
    )
    expect(first.run.bill).toMatchObject({
      entityId: 'pf',
      kind: 'PIX_KEY',
      source: 'MANUAL',
      payee: 'Ana',
      code: 'ana@example.com',
      status: 'PAID',
    })
    const known = await transfers.preview(TENANT, {
      contactId: first.contactId,
      entity: 'PF',
    })
    expect(known.contact).toMatchObject({ id: first.contactId, isNew: false })
    const again = await transfers.send(
      TENANT,
      sendPixSchema.parse({
        contactId: first.contactId,
        amountCents: 100,
        entity: 'PF',
      }),
      USER,
      'CHAT',
    )
    expect(again.contactId).toBe(first.contactId)
    expect(again.run.bill.source).toBe('CHAT')
    expect((await deps.pixContacts.list(TENANT))[0]?.timesPaid).toBe(2)
  })

  it('gives the bill the id it is handed, and a generated one otherwise', async () => {
    const { deps, transfers } = setup()
    const input = sendPixSchema.parse({
      name: 'Ana',
      pixKey: 'ana@example.com',
      amountCents: 2050,
      entity: 'PF',
    })
    const reserved = await transfers.send(
      TENANT,
      input,
      USER,
      'CHAT',
      undefined,
      'reserved-bill',
    )
    expect(reserved.run.bill.id).toBe('reserved-bill')
    expect((await deps.bills.findById(TENANT, 'reserved-bill'))?.status).toBe(
      'PAID',
    )
    const generated = await transfers.send(TENANT, input, USER, 'CHAT')
    expect(generated.run.bill.id).not.toBe('reserved-bill')
    expect(generated.run.bill.id).toEqual(expect.any(String))
  })

  const confirmed = (clientId: string, amountCents = 2050) =>
    sendPixSchema.parse({
      clientId,
      name: 'Ana',
      pixKey: 'ana@example.com',
      amountCents,
      entity: 'PF',
    })

  it.each([
    ['paid', [], 'PAID', null],
    [
      'left to be paid by hand',
      [{ outcome: 'FAILED' as const, reason: 'REFUSED' }],
      'ASSISTED',
      { copyCode: 'ana@example.com', amountCents: 2050 },
    ],
  ])(
    'answers a repeated confirmation with the Pix already %s',
    async (_, script, status, instructions) => {
      const { deps, rail, transfers } = setup()
      rail.willReturn(...script)

      const first = await transfers.sendOnce(
        TENANT,
        confirmed('tap-0001'),
        USER,
      )
      const again = await transfers.sendOnce(
        TENANT,
        confirmed('tap-0001'),
        USER,
      )

      expect(again).toEqual(first)
      expect(first.instructions).toEqual(
        instructions && expect.objectContaining(instructions),
      )
      expect((await deps.bills.findById(TENANT, first.billId))?.status).toBe(
        status,
      )
      expect(rail.requests).toHaveLength(1)
      expect((await deps.pixContacts.list(TENANT))[0]?.timesPaid).toBe(1)
    },
  )

  it('pays each confirmation that has its own id, or none', async () => {
    const { rail, transfers } = setup()
    const { clientId: _, ...unnamed } = confirmed('tap-0001')
    for (const input of [
      confirmed('tap-0001'),
      confirmed('tap-0002'),
      unnamed,
      unnamed,
    ]) {
      await transfers.sendOnce(TENANT, input, USER)
    }
    expect(rail.requests).toHaveLength(4)
  })

  it('refuses the id of another Pix', async () => {
    const { rail, transfers } = setup()
    await transfers.sendOnce(TENANT, confirmed('tap-0001'), USER)

    await expect(
      transfers.sendOnce(TENANT, confirmed('tap-0001', 9900), USER),
    ).rejects.toThrow('This clientId already sent another Pix.')
    expect(rail.requests).toHaveLength(1)
  })

  it('takes the same key typed another way as the same Pix', async () => {
    const { rail, transfers } = setup()
    const first = await transfers.sendOnce(TENANT, confirmed('tap-0001'), USER)
    const again = await transfers.sendOnce(
      TENANT,
      { ...confirmed('tap-0001'), name: 'Ana ', pixKey: ' ANA@example.com' },
      USER,
    )
    expect(again).toEqual(first)
    expect(rail.requests).toHaveLength(1)
  })

  it('lets one of two confirmations at the same moment send', async () => {
    const { deps, rail, transfers } = setup()
    const both = await Promise.allSettled([
      transfers.sendOnce(TENANT, confirmed('tap-0001'), USER),
      transfers.sendOnce(TENANT, confirmed('tap-0001'), USER),
    ])

    expect(both.map(({ status }) => status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ])
    expect(both.find(({ status }) => status === 'rejected')).toMatchObject({
      reason: new ConflictError(
        'This Pix is still being sent. Check your bills before trying again.',
      ),
    })
    const after = await transfers.sendOnce(TENANT, confirmed('tap-0001'), USER)
    expect((await deps.bills.findById(TENANT, after.billId))?.status).toBe(
      'PAID',
    )
    expect(rail.requests).toHaveLength(1)
    expect((await deps.pixContacts.list(TENANT))[0]?.timesPaid).toBe(1)
  })

  it('sends on the repeat what stopped before there was a bill', async () => {
    const { deps, rail, transfers } = setup()
    const save = vi.spyOn(deps.bills, 'save')
    save.mockRejectedValueOnce(new Error('database down'))
    await expect(
      transfers.sendOnce(TENANT, confirmed('tap-0001'), USER),
    ).rejects.toThrow('database down')

    const sent = await transfers.sendOnce(TENANT, confirmed('tap-0001'), USER)

    expect(sent.billId).toBe(save.mock.calls[0]?.[0].id)
    expect((await deps.bills.findById(TENANT, sent.billId))?.status).toBe(
      'PAID',
    )
    expect(rail.requests).toHaveLength(1)
    expect((await deps.pixContacts.list(TENANT))[0]?.timesPaid).toBe(1)
  })

  it.each<[string, (deps: Deps) => Promise<unknown>]>([
    ['is still open', () => Promise.resolve()],
    [
      'a job asked to confirm since',
      deps => makeRequestConfirmations(deps)(TENANT),
    ],
  ])('pays on the repeat an unpaid bill that %s', async (_, meanwhile) => {
    const { deps, rail, transfers } = setup()
    vi.spyOn(deps.payments, 'findPlan').mockRejectedValueOnce(
      new Error('database down'),
    )
    await expect(
      transfers.sendOnce(TENANT, confirmed('tap-0001'), USER),
    ).rejects.toThrow('database down')
    await meanwhile(deps)

    const sent = await transfers.sendOnce(TENANT, confirmed('tap-0001'), USER)

    expect((await deps.bills.findById(TENANT, sent.billId))?.status).toBe(
      'PAID',
    )
    expect(rail.requests).toHaveLength(1)
    expect((await deps.pixContacts.list(TENANT))[0]?.timesPaid).toBe(1)
  })

  it('answers what the first one did while the second waited its turn', async () => {
    const { deps, rail, transfers } = setup()
    rail.willReturn({ outcome: 'FAILED', reason: 'NO_BALANCE' })
    const first = await transfers.sendOnce(TENANT, confirmed('tap-0001'), USER)
    vi.spyOn(deps.bills, 'findById').mockResolvedValueOnce(null)

    const second = await transfers.sendOnce(TENANT, confirmed('tap-0001'), USER)

    expect(first.instructions).not.toBeNull()
    expect(second).toEqual(first)
    expect(rail.requests).toHaveLength(1)
  })

  it('takes over from a confirmation that died only once it is surely gone', async () => {
    const { deps, rail, transfers } = setup()
    const died = new Promise<never>(() => {})
    vi.spyOn(deps.bills, 'save').mockReturnValueOnce(died)
    void transfers.sendOnce(TENANT, confirmed('tap-0001'), USER)
    await vi.waitFor(() => expect(deps.bills.save).toHaveBeenCalled())
    const start = deps.clock.now().getTime()
    const at = (ms: number) => deps.clock.set(new Date(start + ms))

    at(TURN_MS - 1)
    await expect(
      transfers.sendOnce(TENANT, confirmed('tap-0001'), USER),
    ).rejects.toThrow('still being sent')
    at(TURN_MS)
    await transfers.sendOnce(TENANT, confirmed('tap-0001'), USER)

    expect(rail.requests).toHaveLength(1)
  })

  it('needs a contact or a name and a key', () => {
    expect(() =>
      sendPixSchema.parse({ name: 'Ana', amountCents: 1, entity: 'PF' }),
    ).toThrow('Choose a contact, or give a name and a Pix key.')
  })
})
