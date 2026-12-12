import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import {
  ASSISTED_STEP,
  createAccount,
  createBill,
  createFinancialEntity,
  createPaymentPlan,
  Money,
} from '@cashdeck/domain'
import {
  DEFAULT_SAFETY_SETTINGS,
  type ClientAddress,
  type Invoice,
} from '@cashdeck/application'
import { createPrismaClient } from '@/database/client'
import { createPrismaRecords } from '@/repositories/prisma-records'
import { createPrismaRepositories } from '@/repositories/prisma-repositories'

const url = process.env.DATABASE_TEST_URL

const EXPECTED = {
  serviceCode: '01.01',
  competence: '2026-10',
  isExport: false,
  currency: 'BRL',
  brlAmountCents: null,
}

describe.skipIf(!url)('Prisma repositories against a database', () => {
  const db = createPrismaClient(url ?? '')
  const repos = createPrismaRepositories(db, {
    killSwitch: false,
    enabledRails: [],
    dailyCapCents: {},
    confirmAboveCents: null,
    ...DEFAULT_SAFETY_SETTINGS,
  })
  const records = createPrismaRecords(db)
  const tenantId = `it-${randomUUID()}`
  const other = `it-${randomUUID()}`
  const at = new Date()
  const today = at.toISOString().slice(0, 10)

  const entity = createFinancialEntity({
    id: `${tenantId}-pj`,
    tenantId,
    kind: 'PJ',
    name: 'Integration Co',
    taxId: '11222333000181',
    taxRegime: 'SIMPLES_NACIONAL',
  })
  const bill = createBill({
    id: `${tenantId}-bill`,
    tenantId,
    entityId: entity.id,
    kind: 'BOLETO',
    source: 'MANUAL',
    payee: 'Supplier',
    amount: Money.of(12345),
    dueDate: '2026-10-20',
    code: '00199160500000123450000002800012345678901217',
    createdAt: at,
  })

  afterAll(async () => {
    const where = { tenantId: { in: [tenantId, other] } }
    await db.invoice.deleteMany({ where })
    await db.invoiceClient.deleteMany({ where })
    await db.dpsSequence.deleteMany({ where })
    await db.paymentAttempt.deleteMany({ where })
    await db.paymentPlan.deleteMany({ where })
    await db.bill.deleteMany({ where })
    await db.account.deleteMany({ where })
    await db.financialEntity.deleteMany({ where })
    await db.payee.deleteMany({ where })
    await db.auditEvent.deleteMany({ where })
    await db.idempotencyRecord.deleteMany({ where })
    await db.secret.deleteMany({ where })
    await db.$disconnect()
  })

  it('persists the payment flow scoped to one tenant', async () => {
    await repos.entities.save(entity)
    await repos.accounts.save(
      createAccount({
        id: `${tenantId}-acc`,
        tenantId,
        entityId: entity.id,
        institutionId: 'bank',
        name: 'Checking',
        type: 'CHECKING',
        origin: 'MANUAL',
        balance: Money.of(9000),
      }),
    )
    await repos.bills.save(bill)
    await repos.payments.savePlan(
      tenantId,
      createPaymentPlan(bill.id, [
        { mode: 'AUTOMATIC', rail: 'ASAAS', method: 'BOLETO' },
        ASSISTED_STEP,
      ]),
    )
    await repos.payments.addAttempt(tenantId, {
      id: `${tenantId}-att`,
      billId: bill.id,
      stepIndex: 0,
      rail: 'ASAAS',
      mode: 'AUTOMATIC',
      method: 'BOLETO',
      amount: bill.amount,
      outcome: 'PAID',
      reason: null,
      externalId: 'ext',
      idempotencyKey: `${bill.id}:0:BOLETO`,
      at,
    })

    expect(await repos.entities.findById(tenantId, entity.id)).toEqual(entity)
    expect(await repos.entities.findById(other, entity.id)).toBeNull()
    expect(await repos.accounts.listByEntity(tenantId, entity.id)).toHaveLength(
      1,
    )
    expect(await repos.bills.findById(tenantId, bill.id)).toEqual(bill)
    expect(await repos.bills.findById(other, bill.id)).toBeNull()
    expect(
      await repos.bills.findByCode(tenantId, entity.id, bill.code ?? ''),
    ).toEqual(bill)
    expect((await repos.bills.list(tenantId, {}, { limit: 10 })).items).toEqual(
      [bill],
    )
    expect(
      (await repos.payments.findPlan(tenantId, bill.id))?.steps,
    ).toHaveLength(2)
    expect(await repos.payments.listAttempts(tenantId, bill.id)).toHaveLength(1)
    expect(
      await repos.payments.committedCents(tenantId, entity.id, today, 'ASAAS'),
    ).toBeGreaterThanOrEqual(0)
  })

  it('keeps payees, idempotency, audit and secrets per tenant', async () => {
    await repos.payees.remember(tenantId, entity.id, 'supplier')
    await repos.payees.remember(tenantId, entity.id, 'supplier')
    expect(await repos.payees.isKnown(tenantId, entity.id, 'supplier')).toBe(
      true,
    )
    expect(await repos.payees.isKnown(other, entity.id, 'supplier')).toBe(false)

    await repos.idempotency.save(tenantId, 'k', 'payment', { outcome: 'PAID' })
    await repos.idempotency.save(tenantId, 'k', 'payment', {
      outcome: 'FAILED',
    })
    expect(await repos.idempotency.find(tenantId, 'k')).toEqual({
      outcome: 'PAID',
    })
    expect(await repos.idempotency.find(other, 'k')).toBeNull()

    await repos.secrets.put(tenantId, 'inter', 'v1.a')
    await repos.secrets.put(tenantId, 'inter', 'v1.b')
    expect(await repos.secrets.get(tenantId, 'inter')).toBe('v1.b')
    expect(await repos.secrets.get(other, 'inter')).toBeNull()

    await repos.audit.record({
      id: `${tenantId}-audit`,
      tenantId,
      actor: 'SYSTEM',
      action: 'payment.attempt',
      subjectId: bill.id,
      rail: 'ASAAS',
      result: 'PAID',
      details: { step: 0 },
      at,
    })
    expect(await db.auditEvent.count({ where: { tenantId } })).toBe(1)
    expect(await repos.settings.get(tenantId, entity.id)).toMatchObject({
      killSwitch: false,
    })
  })

  describe('DPS numbering', () => {
    const draft = (id: string, entityId: string): Invoice => ({
      id: `${tenantId}-${id}`,
      tenantId,
      entityId,
      clientId: `${tenantId}-client`,
      templateId: null,
      issuer: 'sefin',
      externalId: null,
      number: null,
      status: 'DRAFT',
      amount: Money.of(100000),
      fxRate: null,
      brlAmountCents: null,
      isExport: false,
      competence: '2026-10',
      issueOn: '2026-10-01',
      description: 'Software development',
      serviceCode: '01.01',
      pdfUrl: null,
      xmlUrl: null,
      createdAt: new Date('2026-10-01T12:00:00Z'),
      dps: null,
    })

    async function saved(id: string, entityId: string) {
      const invoice = draft(id, entityId)
      await records.invoices.save(invoice)
      return invoice
    }

    it('numbers two invoices of one entity n and n+1 and another entity from 1', async () => {
      const a = await saved('n-a', 'ent-n1')
      const b = await saved('n-b', 'ent-n1')
      const c = await saved('n-c', 'ent-n2')
      expect(
        await records.invoices.reserveDpsNumber(tenantId, a.id, '1', EXPECTED),
      ).toEqual({ series: '1', number: 1 })
      expect(
        await records.invoices.reserveDpsNumber(tenantId, b.id, '1', EXPECTED),
      ).toEqual({ series: '1', number: 2 })
      expect(
        await records.invoices.reserveDpsNumber(tenantId, c.id, '1', EXPECTED),
      ).toEqual({ series: '1', number: 1 })
      expect((await records.invoices.findById(tenantId, b.id))?.dps).toEqual({
        series: '1',
        number: 2,
      })
    })

    it('keeps a separate sequence per series', async () => {
      const a = await saved('s-a', 'ent-s')
      const b = await saved('s-b', 'ent-s')
      await records.invoices.reserveDpsNumber(tenantId, a.id, '1', EXPECTED)
      expect(
        await records.invoices.reserveDpsNumber(tenantId, b.id, '2', EXPECTED),
      ).toEqual({ series: '2', number: 1 })
    })

    it('returns the existing reservation and advances the sequence once', async () => {
      const a = await saved('r-a', 'ent-r')
      const b = await saved('r-b', 'ent-r')
      const first = await records.invoices.reserveDpsNumber(
        tenantId,
        a.id,
        '1',
        EXPECTED,
      )
      expect(
        await records.invoices.reserveDpsNumber(tenantId, a.id, '1', EXPECTED),
      ).toEqual(first)
      expect(
        (await records.invoices.reserveDpsNumber(tenantId, b.id, '1', EXPECTED))
          ?.number,
      ).toBe((first?.number ?? 0) + 1)
    })

    it('gives exactly 1 to 20 to 20 concurrent reserves on 20 invoices', async () => {
      const invoices = await Promise.all(
        Array.from({ length: 20 }, (_, i) => saved(`c-${i}`, 'ent-c')),
      )
      const reserved = await Promise.all(
        invoices.map(i =>
          records.invoices.reserveDpsNumber(tenantId, i.id, '1', EXPECTED),
        ),
      )
      expect(
        reserved.map(r => r?.number).sort((x, y) => (x ?? 0) - (y ?? 0)),
      ).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
    })

    it('gives one number to concurrent reserves on the same invoice', async () => {
      const a = await saved('x-a', 'ent-x')
      const b = await saved('x-b', 'ent-x')
      const reserved = await Promise.all(
        Array.from({ length: 10 }, () =>
          records.invoices.reserveDpsNumber(tenantId, a.id, '1', EXPECTED),
        ),
      )
      expect(new Set(reserved.map(r => r?.number)).size).toBe(1)
      expect(
        (await records.invoices.reserveDpsNumber(tenantId, b.id, '1', EXPECTED))
          ?.number,
      ).toBe((reserved[0]?.number ?? 0) + 1)
    })

    it('never lets save clear or change the reserved number', async () => {
      const a = await saved('v-a', 'ent-v')
      const dps = await records.invoices.reserveDpsNumber(
        tenantId,
        a.id,
        '1',
        EXPECTED,
      )
      await records.invoices.save({ ...a, description: 'Edited', dps: null })
      expect(await records.invoices.findById(tenantId, a.id)).toMatchObject({
        description: 'Edited',
        dps,
      })
      await records.invoices.save({ ...a, dps: { series: '1', number: 999 } })
      expect((await records.invoices.findById(tenantId, a.id))?.dps).toEqual(
        dps,
      )
    })

    it('writes a draft edit only before its number is reserved', async () => {
      const a = await saved('w-a', 'ent-w')
      const edited = { ...a, description: 'Edited' }
      expect(await records.invoices.saveDraft(edited)).toBe(true)
      await records.invoices.reserveDpsNumber(tenantId, a.id, '1', EXPECTED)
      expect(
        await records.invoices.saveDraft({ ...a, description: 'Late' }),
      ).toBe(false)
      expect(
        (await records.invoices.findById(tenantId, a.id))?.description,
      ).toBe('Edited')
    })

    describe('guarded reservation', () => {
      const mismatches = [
        ['service code', { ...EXPECTED, serviceCode: '01.07' }],
        ['competence', { ...EXPECTED, competence: '2026-11' }],
        ['export flag', { ...EXPECTED, isExport: true }],
        ['currency', { ...EXPECTED, currency: 'USD' }],
        ['brl total', { ...EXPECTED, brlAmountCents: 1205815 }],
      ] as const

      it.each(mismatches)(
        'returns null, writes nothing and keeps the sequence when the %s differs',
        async (field, expected) => {
          const entityId = `ent-g-${field.replace(' ', '-')}`
          const a = await saved(`g-a-${field}`, entityId)
          const b = await saved(`g-b-${field}`, entityId)
          expect(
            await records.invoices.reserveDpsNumber(
              tenantId,
              a.id,
              '1',
              expected,
            ),
          ).toBeNull()
          expect(
            (await records.invoices.findById(tenantId, a.id))?.dps ?? null,
          ).toBeNull()
          expect(
            await records.invoices.reserveDpsNumber(
              tenantId,
              b.id,
              '1',
              EXPECTED,
            ),
          ).toEqual({ series: '1', number: 1 })
        },
      )

      it('returns the held number whatever is expected', async () => {
        const a = await saved('g-held', 'ent-g-held')
        const held = await records.invoices.reserveDpsNumber(
          tenantId,
          a.id,
          '1',
          EXPECTED,
        )
        expect(
          await records.invoices.reserveDpsNumber(tenantId, a.id, '1', {
            serviceCode: '01.07',
            competence: '2026-11',
            isExport: true,
            currency: 'BRL',
            brlAmountCents: null,
          }),
        ).toEqual(held)
      })

      it('still throws not found for an unknown invoice', async () => {
        await expect(
          records.invoices.reserveDpsNumber(tenantId, 'g-missing', '1', {
            ...EXPECTED,
            serviceCode: '01.07',
          }),
        ).rejects.toThrow('Invoice')
      })
    })

    it('refuses to store one number on two invoices of an entity', async () => {
      const a = await saved('u-a', 'ent-u')
      const b = await saved('u-b', 'ent-u')
      const dps = await records.invoices.reserveDpsNumber(
        tenantId,
        a.id,
        '1',
        EXPECTED,
      )
      await expect(
        db.invoice.update({
          where: { id: b.id },
          data: { dpsSeries: dps?.series, dpsNumber: dps?.number },
        }),
      ).rejects.toThrow()
    })
  })

  describe('the address of an invoice client', () => {
    const ADDRESS: ClientAddress = {
      street: 'Main St',
      number: '100',
      complement: 'Suite 4',
      district: 'Downtown',
      city: 'Springfield',
      state: 'IL',
      postalCode: '62701',
    }
    const client = (id: string, address: ClientAddress | null) => ({
      id: `${tenantId}-${id}`,
      tenantId,
      entityId: entity.id,
      name: `Acme ${id}`,
      taxId: null,
      country: 'US',
      address,
    })

    it('returns the address it saved, by id and by name', async () => {
      const saved = client('addr', ADDRESS)
      await records.invoices.saveClient(saved)
      expect(await records.invoices.findClient(tenantId, saved.id)).toEqual(
        saved,
      )
      expect(
        await records.invoices.findClientByName(
          tenantId,
          entity.id,
          saved.name,
        ),
      ).toEqual(saved)
    })

    it('keeps a null complement null', async () => {
      const saved = client('nocpl', { ...ADDRESS, complement: null })
      await records.invoices.saveClient(saved)
      expect(
        (await records.invoices.findClient(tenantId, saved.id))?.address,
      ).toEqual({ ...ADDRESS, complement: null })
    })

    it('returns null for a client saved without an address', async () => {
      const saved = client('none', null)
      await records.invoices.saveClient(saved)
      expect(await records.invoices.findClient(tenantId, saved.id)).toEqual(
        saved,
      )
    })

    it('replaces then clears the address of a stored client', async () => {
      const first = client('swap', ADDRESS)
      await records.invoices.saveClient(first)
      const moved = { ...ADDRESS, city: 'Shelbyville', complement: null }
      await records.invoices.saveClient({ ...first, address: moved })
      expect(
        (await records.invoices.findClient(tenantId, first.id))?.address,
      ).toEqual(moved)
      await records.invoices.saveClient({ ...first, address: null })
      expect(
        (await records.invoices.findClient(tenantId, first.id))?.address,
      ).toBeNull()
    })

    it('maps a row with no street to null even when another column is set', async () => {
      const id = `${tenantId}-partial`
      await db.$executeRaw`INSERT INTO invoice_clients (id, tenant_id, entity_id, name, country, address_city) VALUES (${id}, ${tenantId}, ${entity.id}, 'Acme partial', 'US', 'Springfield')`
      expect(
        (await records.invoices.findClient(tenantId, id))?.address,
      ).toBeNull()
    })

    it('does not show the address of one tenant to another', async () => {
      const saved = client('iso', ADDRESS)
      await records.invoices.saveClient(saved)
      expect(await records.invoices.findClient(other, saved.id)).toBeNull()
    })
  })
})
