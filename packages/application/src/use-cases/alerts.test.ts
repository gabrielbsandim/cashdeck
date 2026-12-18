import { describe, expect, it } from 'vitest'
import { ALERT_TYPES, type Alert, Money } from '@cashdeck/domain'
import { NotFoundError } from '@/errors/errors'
import { type AlertInput } from '@/ports/alerts'
import {
  InMemoryAlertRepository,
  InMemoryDeviceTokenRepository,
  RecordingAlertEmitter,
} from '@/testing/alerts'
import { bill, invoice } from '@/testing/deps.test-helpers'
import { FakeNotifier } from '@/testing/providers'
import { InMemoryDocumentStore } from '@/testing/records'
import { InMemoryAuditLog } from '@/testing/repositories'
import { NOW, TENANT } from '@/testing/scenario.test-helpers'
import { FixedClock, SequentialIdGenerator } from '@/testing/system'
import {
  ALERT_TEXTS,
  ALERT_TEXTS_EN,
  alertText,
  amountRequiredAlert,
  assistedAlert,
  billAlert,
  cardClosedAlert,
  emitAlert,
  formatDay,
  formatMoney,
  invoiceAlert,
  jobFailedAlert,
  makeReportJobFailure,
  makeReportJobPartialFailure,
  manualMethod,
} from '@/use-cases/alert-events'
import {
  makeAlertEmitter,
  makeAlerts,
  mutedAlertTypes,
} from '@/use-cases/alerts'

class BrokenNotifier extends FakeNotifier {
  override async notify(): Promise<void> {
    throw new Error('push refused')
  }
}

class BrokenAlertStore extends InMemoryAlertRepository {
  override async add(): Promise<boolean> {
    throw new Error('database down')
  }
}

function setup(notifier = new FakeNotifier()) {
  const deps = {
    alertStore: new InMemoryAlertRepository(),
    devices: new InMemoryDeviceTokenRepository(),
    documents: new InMemoryDocumentStore(),
    notifier,
    audit: new InMemoryAuditLog(),
    clock: new FixedClock(NOW),
    ids: new SequentialIdGenerator('a'),
  }
  return {
    deps,
    emitter: makeAlertEmitter(deps),
    alerts: makeAlerts(deps),
  }
}

const due = billAlert(
  'BILL_DUE_SOON',
  bill({ id: 'b1', payee: 'Power company', dueDate: '2026-10-09' }),
)

describe('alert text', () => {
  it('formats money and days for pt-BR', () => {
    expect(formatMoney(Money.of(12345))).toBe('R$ 123,45')
    expect(formatMoney(Money.of(1000, 'USD'))).toBe('US$ 10,00')
    expect(formatDay('2026-10-09')).toBe('09/10')
  })

  it('writes a title and body for every type', () => {
    const data = {
      payee: 'Supplier',
      amount: 'R$ 1,00',
      dueDate: '09/10',
      rail: 'Asaas',
      method: 'PIX',
      shortfall: 'R$ 5,00',
      invoice: 'Nota 7',
      client: 'Client',
      card: 'Card Bank Visa',
      closing: '01/10',
      source: 'DDA',
      job: 'capture',
      error: 'Error: boom',
      merchant: 'Store',
      usual: 'R$ 1,00',
      times: '3',
      day: '05/10',
      name: 'Streaming',
      previous: 'R$ 1,00',
      percent: '10',
      average: 'R$ 1,00',
      institution: 'Bank',
      hours: '50',
      category: 'Groceries',
      spent: 'R$ 400,00',
      limit: 'R$ 500,00',
      month: '2026-09',
      income: 'R$ 8.000,00',
      expenses: 'R$ 6.000,00',
      device: 'Laptop',
    }
    for (const type of ALERT_TYPES) {
      for (const text of [
        ALERT_TEXTS[type](data),
        ALERT_TEXTS_EN[type](data),
      ]) {
        expect(text.title.length).toBeGreaterThan(0)
        expect(text.body).not.toContain('undefined')
      }
    }
  })

  it('speaks English with the raw data keys', () => {
    const missing = amountRequiredAlert(TENANT, 'pf', 'GMAIL', {
      externalId: 'm1',
      payee: 'Water',
    })
    expect(missing.data).toMatchObject({
      source: 'e-mail',
      sourceKind: 'GMAIL',
    })
    expect(alertText('BILL_NEEDS_AMOUNT', missing.data, 'en').body).toBe(
      'Water arrived by email without an amount; add the bill in the app.',
    )
    expect(
      alertText('BILL_NEEDS_AMOUNT', { payee: 'Gas', source: 'DDA' }, 'en')
        .body,
    ).toContain('arrived by DDA')
    expect(alertText('BILL_DUE_SOON', due.data, 'pt').title).toBe(
      'Conta vence amanhã',
    )
    expect(alertText('BILL_DUE_SOON', due.data, 'en')).toEqual({
      title: 'Bill due tomorrow',
      body: `Power company · ${due.data.amount} is still unpaid.`,
    })
    const issued = invoiceAlert(invoice({ id: 'i', number: '7' }), 'Client')
    expect(alertText('INVOICE_ISSUED', issued?.data ?? {}, 'en').body).toMatch(
      /^Invoice 7 to Client/,
    )
    const unnumbered = invoiceAlert(
      invoice({ id: 'r', status: 'REJECTED' }),
      'Client',
    )
    expect(unnumbered?.data.number).toBe('')
    expect(
      alertText('INVOICE_FAILED', unnumbered?.data ?? {}, 'en').body,
    ).toMatch(/^Invoice to Client .* was rejected\.$/)
  })

  it('tells how to pay a bill by hand', () => {
    const pix = bill({ id: 'p', pixCode: 'pix-payload' })
    const barcode = bill({ id: 'c' })
    const none = bill({ id: 'n', code: null, payee: null })
    expect([pix, barcode, none].map(manualMethod)).toEqual([
      'PIX',
      'BARCODE',
      'NONE',
    ])
    expect(assistedAlert(pix, 'NOT_CONFIGURED').data).toMatchObject({
      method: 'PIX',
      hasPixCode: 'true',
      reason: 'NOT_CONFIGURED',
    })
    expect(assistedAlert(none, null).data).toMatchObject({
      payee: 'Conta',
      hasPixCode: 'false',
      reason: '',
    })
  })

  it('points a Pix key transfer to the key, not to a barcode', () => {
    const transfer = bill({
      id: 'k',
      kind: 'PIX_KEY',
      code: 'contact@example.com',
      payee: 'Savings',
    })
    expect(manualMethod(transfer)).toBe('PIX_KEY')
    const data = assistedAlert(transfer, null).data
    expect(alertText('PAYMENT_ASSISTED', data, 'pt').body).toMatch(
      /faça o Pix para a chave no app do banco\.$/,
    )
    expect(alertText('PAYMENT_ASSISTED', data, 'en').body).toMatch(
      /send the Pix to the key in your bank app\.$/,
    )
  })

  it('alerts issued and rejected invoices only', () => {
    expect(
      invoiceAlert(invoice({ id: 'i', number: '7' }), 'Client'),
    ).toMatchObject({
      type: 'INVOICE_ISSUED',
      invoiceId: 'i',
      data: { invoice: 'Nota 7', client: 'Client' },
    })
    expect(
      invoiceAlert(invoice({ id: 'r', status: 'REJECTED' }), 'Client')?.data
        .invoice,
    ).toBe('Nota')
    expect(
      invoiceAlert(invoice({ id: 'p', status: 'PROCESSING' }), 'Client'),
    ).toBeNull()
  })

  it('names the closed card statement', () => {
    expect(
      cardClosedAlert(TENANT, {
        id: 's1',
        entityId: 'pj',
        card: 'Visa 1234',
        issuer: 'Card Bank',
        closing: '2026-10-01',
        due: '2026-10-25',
      }),
    ).toMatchObject({
      type: 'CARD_BILL_CLOSED',
      data: { card: 'Card Bank Visa 1234', closing: '01/10' },
    })
  })

  it('raises one job failure alert per job and day', async () => {
    const recorder = new RecordingAlertEmitter()
    const clock = new FixedClock(NOW)
    const report = makeReportJobFailure({ alerts: recorder, clock })
    await report(TENANT, 'capture', new Error('x'.repeat(200)))
    await report(TENANT, 'capture', new Error('again'))
    await report(TENANT, 'alerts', 'not an error')
    clock.set(new Date(NOW.getTime() + 86_400_000))
    await report(TENANT, 'capture', new TypeError('next day'))
    expect(recorder.emitted.map(row => [row.dedupeKey, row.data])).toEqual([
      [
        'JOB_FAILED:capture:2026-10-08',
        { job: 'capture', error: `Error: ${'x'.repeat(133)}` },
      ],
      [
        'JOB_FAILED:alerts:2026-10-08',
        { job: 'alerts', error: 'Unknown error' },
      ],
      [
        'JOB_FAILED:capture:2026-10-09',
        { job: 'capture', error: 'TypeError: next day' },
      ],
    ])
    expect(
      jobFailedAlert(TENANT, 'invoices', new Error('down'), '2026-10-08').type,
    ).toBe('JOB_FAILED')
  })

  it('raises a job alert with the count when a run leaves items behind', async () => {
    const recorder = new RecordingAlertEmitter()
    const clock = new FixedClock(NOW)
    const report = makeReportJobPartialFailure({ alerts: recorder, clock })
    const failed = makeReportJobFailure({ alerts: recorder, clock })
    await report(TENANT, 'capture', 0)
    await report(TENANT, 'capture', 2)
    await report(TENANT, 'capture', 3)
    await failed(TENANT, 'capture', new Error('boom'))
    await report(TENANT, 'invoices', 1)
    expect(recorder.emitted.map(row => [row.dedupeKey, row.data])).toEqual([
      ['JOB_FAILED:capture:2026-10-08', { job: 'capture', failures: '2' }],
      ['JOB_FAILED:invoices:2026-10-08', { job: 'invoices', failures: '1' }],
    ])
    expect(
      alertText('JOB_FAILED', { job: 'capture', failures: '2' }, 'pt'),
    ).toEqual({
      title: 'Rotina automática com falhas',
      body: 'capture terminou, mas 2 itens falharam.',
    })
    expect(
      alertText('JOB_FAILED', { job: 'invoices', failures: '1' }, 'pt').body,
    ).toBe('invoices terminou, mas 1 item falhou.')
    expect(
      alertText('JOB_FAILED', { job: 'capture', failures: '2' }, 'en'),
    ).toEqual({
      title: 'Scheduled job partly failed',
      body: 'capture finished, but 2 items failed.',
    })
    expect(
      alertText('JOB_FAILED', { job: 'invoices', failures: '1' }, 'en').body,
    ).toBe('invoices finished, but 1 item failed.')
  })

  it('names the company in its monthly recap', () => {
    const data = { month: '2026-09', income: 'R$ 1,00', expenses: 'R$ 2,00' }
    expect(alertText('MONTHLY_RECAP', data, 'pt').title).toBe(
      'Retrospectiva de setembro',
    )
    expect(
      alertText('MONTHLY_RECAP', { ...data, entity: 'PJ' }, 'pt').title,
    ).toBe('Retrospectiva da empresa em setembro')
    expect(
      alertText('MONTHLY_RECAP', { ...data, entity: 'PJ' }, 'en').title,
    ).toBe("Your company's September recap")
  })

  it('emits through the hook only when wired', async () => {
    const recorder = new RecordingAlertEmitter()
    await emitAlert(undefined, due)
    await emitAlert(recorder, null)
    await emitAlert(recorder, due)
    expect(recorder.types()).toEqual(['BILL_DUE_SOON'])
  })
})

describe('alert emitter', () => {
  it('stores the alert and pushes it with its references', async () => {
    const notifier = new FakeNotifier()
    const { deps, emitter } = setup(notifier)
    const alert = await emitter.emit(due)
    expect(alert).toMatchObject({
      id: 'a_1',
      title: 'Conta vence amanhã',
      body: 'Power company · R$ 123,45 ainda não foi paga.',
      billId: 'b1',
      invoiceId: null,
      readAt: null,
    })
    expect(notifier.sent).toEqual([
      expect.objectContaining({
        type: 'BILL_DUE_SOON',
        localized: {
          pt: {
            title: 'Conta vence amanhã',
            body: `Power company · ${due.data.amount} ainda não foi paga.`,
          },
          en: {
            title: 'Bill due tomorrow',
            body: `Power company · ${due.data.amount} is still unpaid.`,
          },
        },
        data: expect.objectContaining({
          alertId: 'a_1',
          alertType: 'BILL_DUE_SOON',
          billId: 'b1',
          entityId: 'pf',
        }),
      }),
    ])
    expect(notifier.sent[0]?.data).not.toHaveProperty('invoiceId')
    expect(deps.audit.events.at(-1)).toMatchObject({
      action: 'alert.push',
      result: 'SENT',
    })
    expect(await emitter.emit(due)).toBeNull()
    expect(notifier.sent).toHaveLength(1)
  })

  it('keeps a muted type in the inbox without a push', async () => {
    const notifier = new FakeNotifier()
    const { deps, emitter, alerts } = setup(notifier)
    await alerts.updateSettings(TENANT, { muted: { BILL_DUE_SOON: true } })
    const bare: AlertInput = {
      tenantId: TENANT,
      type: 'BILL_DUE_SOON',
      data: due.data,
    }
    expect(await emitter.emit(bare)).toMatchObject({
      entityId: null,
      billId: null,
      dedupeKey: null,
    })
    expect(notifier.sent).toHaveLength(0)
    expect(await deps.alertStore.unreadCount(TENANT)).toBe(1)
  })

  it('records a failed push and still keeps the alert', async () => {
    const { deps, emitter } = setup(new BrokenNotifier())
    expect(await emitter.emit(due)).not.toBeNull()
    expect(deps.audit.events.at(-1)).toMatchObject({
      result: 'FAILED',
      details: { reason: 'Error: push refused' },
    })
  })

  it('never throws at the caller', async () => {
    const deps = { ...setup().deps, alertStore: new BrokenAlertStore() }
    expect(await makeAlertEmitter(deps).emit(due)).toBeNull()
  })
})

describe('alert inbox', () => {
  async function seeded() {
    const context = setup()
    for (const id of ['b1', 'b2', 'b3']) {
      context.deps.clock.set(new Date(NOW.getTime() + Number(id[1]) * 1000))
      await context.emitter.emit(billAlert('BILL_CAPTURED', bill({ id })))
    }
    return context
  }

  it('lists newest first, pages and filters unread', async () => {
    const { alerts } = await seeded()
    const first = await alerts.list(TENANT, { limit: 2 })
    expect(first.items.map(alert => alert.billId)).toEqual(['b3', 'b2'])
    expect(first.nextCursor).toBe('2')
    const rest = await alerts.list(TENANT, { limit: 2, cursor: '2' })
    expect(rest).toMatchObject({ nextCursor: null })
    await alerts.markRead(TENANT, first.items[0]!.id)
    const unread = await alerts.list(TENANT, { limit: 10, unread: 'true' })
    expect(unread.items.map(alert => alert.billId)).toEqual(['b2', 'b1'])
    expect(await alerts.unreadCount(TENANT)).toEqual({ unread: 2 })
  })

  it('marks one read once and all read at the time it is asked', async () => {
    const { deps, alerts } = await seeded()
    const [newest] = (await alerts.list(TENANT, { limit: 1 })).items
    const read = await alerts.markRead(TENANT, newest!.id)
    deps.clock.set(new Date('2026-10-09T12:00:00Z'))
    expect((await alerts.markRead(TENANT, newest!.id)).readAt).toBe(read.readAt)
    expect(await alerts.markAllRead(TENANT)).toEqual({ updated: 2 })
    expect(await alerts.markAllRead(TENANT)).toEqual({ updated: 0 })
    expect(await alerts.markAllRead('other')).toEqual({ updated: 0 })
    await expect(alerts.markRead(TENANT, 'nope')).rejects.toThrow(NotFoundError)
  })

  it('mutes and unmutes types', async () => {
    const { deps, alerts } = setup()
    expect((await alerts.settings(TENANT)).types).toHaveLength(
      ALERT_TYPES.length,
    )
    await alerts.updateSettings(TENANT, {
      muted: { PAYMENT_PAID: true, BILL_CAPTURED: true },
    })
    const view = await alerts.updateSettings(TENANT, {
      muted: { BILL_CAPTURED: false },
    })
    expect(view.types.filter(type => type.muted)).toEqual([
      { type: 'PAYMENT_PAID', muted: true },
    ])
    expect(await mutedAlertTypes(deps.documents, TENANT)).toEqual([
      'PAYMENT_PAID',
    ])
  })

  it('registers, refreshes and removes device tokens', async () => {
    const { deps, alerts } = setup()
    const first = await alerts.registerDevice(TENANT, {
      token: 'device-1',
      platform: 'ANDROID',
      locale: 'pt',
    })
    expect(first).toEqual({
      token: 'device-1',
      platform: 'ANDROID',
      locale: 'pt',
      createdAt: NOW.toISOString(),
      lastSeenAt: NOW.toISOString(),
    })
    deps.clock.set(new Date('2026-10-09T12:00:00Z'))
    const again = await alerts.registerDevice(TENANT, {
      token: 'device-1',
      platform: 'ANDROID',
      locale: 'en',
    })
    expect(again).toMatchObject({
      locale: 'en',
      createdAt: NOW.toISOString(),
      lastSeenAt: '2026-10-09T12:00:00.000Z',
    })
    expect(await alerts.removeDevice('other', 'device-1')).toEqual({
      removed: false,
    })
    expect(await alerts.removeDevice(TENANT, 'device-1')).toEqual({
      removed: true,
    })
    expect(await deps.devices.list(TENANT)).toEqual([])
  })
})

describe('alert fakes', () => {
  it('records emitted alerts and repeats nothing with a key', async () => {
    const recorder = new RecordingAlertEmitter()
    const bare = { tenantId: TENANT, type: 'LOW_BALANCE' as const, data: {} }
    expect(await recorder.emit(bare)).toMatchObject({
      entityId: null,
      dedupeKey: null,
    })
    expect(await recorder.emit(bare)).not.toBeNull()
    expect(await recorder.emit(due)).toMatchObject({ billId: 'b1' })
    expect(await recorder.emit(due)).toBeNull()
    expect(recorder.types()).toEqual([
      'LOW_BALANCE',
      'LOW_BALANCE',
      'BILL_DUE_SOON',
    ])
  })

  it('keeps alerts without a key apart and tenants apart', async () => {
    const store = new InMemoryAlertRepository()
    const alert: Alert = {
      id: 'x',
      tenantId: TENANT,
      type: 'LOW_BALANCE',
      entityId: null,
      billId: null,
      invoiceId: null,
      title: 't',
      body: 'b',
      data: {},
      dedupeKey: null,
      createdAt: NOW,
      readAt: null,
    }
    expect(await store.add(alert)).toBe(true)
    expect(await store.add({ ...alert, id: 'y' })).toBe(true)
    expect(await store.add({ ...alert, id: 'z', tenantId: 'other' })).toBe(true)
    expect(
      (await store.list(TENANT, {}, { limit: 5 })).items.map(row => row.id),
    ).toEqual(['x', 'y'])
    expect(await store.findById('other', 'x')).toBeNull()
    expect(await store.unreadCount(TENANT)).toBe(2)
  })
})

describe('pix requested alert texts', () => {
  const data = {
    payee: 'Ana Souza',
    amount: 'R$ 4.705,00',
    device: 'Notebook',
    threadId: 'sess-1.req-00000001',
    actionId: 'sess-1.req-00000001',
  }

  it.each(['pt', 'en'] as const)(
    'names payee, amount and who asked in %s',
    locale => {
      const { title, body } = alertText('PIX_REQUESTED', data, locale)
      expect(title).not.toBe('')
      expect(body).toContain('Ana Souza')
      expect(body).toContain('R$ 4.705,00')
      expect(body).toContain('Notebook')
    },
  )

  it('speaks each language', () => {
    expect(alertText('PIX_REQUESTED', data, 'pt')).not.toEqual(
      alertText('PIX_REQUESTED', data, 'en'),
    )
    expect(ALERT_TEXTS.PIX_REQUESTED(data)).toEqual(
      alertText('PIX_REQUESTED', data, 'pt'),
    )
    expect(ALERT_TEXTS_EN.PIX_REQUESTED(data)).toEqual(
      alertText('PIX_REQUESTED', data, 'en'),
    )
  })
})
