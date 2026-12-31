import { describe, expect, it } from 'vitest'
import {
  createPaymentPlan,
  encodeBrCode,
  Money,
  recipientKeys,
} from '@cashdeck/domain'
import { type ChatAction, type ChatScope } from '@/ports/chat'
import { type PaymentRail } from '@/ports/payment-rail'
import {
  account,
  bill,
  fullDeps,
  transaction,
} from '@/testing/deps.test-helpers'
import {
  FakePaymentRail,
  FakeRecipientDirectory,
  FakePixLocationResolver,
} from '@/testing/providers'
import { FakeDocumentTextReader } from '@/testing/services'
import {
  BOLETO_BARCODE,
  BOLETO_LINE,
  dynamicPix,
  NOW,
  PIX_NO_AMOUNT,
  TAX_BARCODE,
  UNDATED_TAX_BARCODE,
  TENANT,
} from '@/testing/scenario.test-helpers'
import { AUTO_DEBIT_COLLECTION } from '@/use-cases/auto-debit'
import { ensureCategories } from '@/use-cases/categorization'
import { makeChatTools, type Proposal } from '@/use-cases/chat/tools'

const TAX_LINE = '856000000013500003282026610200000004000001230002'
const REFERENCE_BARCODE = '81780000000100000552026102000000000000456000'
const CONDO = {
  name: 'Condominio Exemplo',
  taxId: '11.222.333/0001-81',
  bank: '001',
}

async function seeded(rails: PaymentRail[] = []) {
  const deps = fullDeps({ rails })
  await deps.accounts.save(
    account({ id: 'pf-1', entityId: 'pf', name: 'Checking' }),
  )
  await deps.accounts.save(
    account({
      id: 'pf-card',
      entityId: 'pf',
      type: 'CREDIT_CARD',
      balance: Money.of(-30000),
    }),
  )
  await deps.accounts.save(
    account({
      id: 'pf-inv',
      entityId: 'pf',
      type: 'INVESTMENT',
      balance: Money.of(500000),
    }),
  )
  await deps.accounts.save(account({ id: 'pj-1', entityId: 'pj' }))
  const categories = await ensureCategories(deps, TENANT)
  const id = (key: string) =>
    categories.find(category => category.key === key)?.id as string
  const rows = [
    transaction({
      id: 'm1',
      accountId: 'pf-1',
      description: 'Mercado Sol',
      amount: Money.of(-10000),
      bookedOn: '2026-10-05',
      categoryId: id('groceries'),
      categorizedBy: 'RULE',
      categoryConfidence: 1,
      note: 'weekly',
    }),
    transaction({
      id: 'm2',
      accountId: 'pf-1',
      description: 'MERCADO SOL',
      amount: Money.of(-8000),
      bookedOn: '2026-09-05',
      categoryId: id('groceries'),
    }),
    transaction({
      id: 'salary',
      accountId: 'pf-1',
      description: 'Salary',
      amount: Money.of(700000),
      bookedOn: '2026-10-01',
    }),
    transaction({
      id: 'move',
      accountId: 'pf-1',
      description: 'To company',
      amount: Money.of(-1000),
      bookedOn: '2026-10-02',
      transferGroupId: 'g1',
    }),
    transaction({
      id: 'fee',
      accountId: 'pf-1',
      description: 'Old fee',
      amount: Money.of(-300),
      bookedOn: '2026-09-10',
      categoryId: 'retired-category',
    }),
    transaction({
      id: 'pix',
      accountId: 'pf-1',
      description: 'PIX 123',
      amount: Money.of(-500),
      bookedOn: '2026-10-03',
    }),
    transaction({
      id: 'income',
      accountId: 'pj-1',
      description: 'Client Inc',
      amount: Money.of(900000),
      bookedOn: '2026-10-04',
    }),
    transaction({
      id: 'billed',
      accountId: 'pj-1',
      description: 'Client Inc',
      amount: Money.of(900000),
      bookedOn: '2026-09-04',
      invoiceId: 'inv1',
    }),
  ]
  for (const row of rows) {
    await deps.transactions.save(row)
  }
  await deps.bills.save(bill({ id: 'b-pf', entityId: 'pf', payee: 'Energy' }))
  await deps.bills.save(bill({ id: 'b-pj', entityId: 'pj', payee: 'Tax' }))
  await deps.bills.save(
    bill({ id: 'b-paid', entityId: 'pf', status: 'PAID', payee: null }),
  )
  return { deps, id }
}

const reading = (fields: Record<string, unknown>) => ({
  paymentCode: '',
  pixCode: '',
  payee: '',
  amount: 0,
  dueDate: '',
  ...fields,
})

async function toolsFor(scope: ChatScope, rails: PaymentRail[] = []) {
  const { deps, id } = await seeded(rails)
  const proposals: Proposal[] = []
  const tools = makeChatTools(deps)({
    tenantId: TENANT,
    threadId: 'th1',
    scope,
    propose: async proposal => {
      proposals.push(proposal)
      return { id: `act-${proposals.length}` } as ChatAction
    },
  })
  const run = (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.find(candidate => candidate.name === name)
    if (!tool) {
      throw new Error(`no tool ${name}`)
    }
    return tool.run(args) as Promise<Record<string, unknown>>
  }
  return { deps, id, proposals, run, tools }
}

describe('chat read tools', () => {
  it('queries transactions in scope with filters', async () => {
    const { run } = await toolsFor('PF')
    const recent = await run('query_transactions', {})
    expect(recent).toMatchObject({ count: 5, total: '6882.00' })
    const out = await run('query_transactions', {
      direction: 'out',
      from: '2026-09-01',
      limit: 1,
    })
    expect(out).toMatchObject({ count: 5 })
    expect(out.items).toHaveLength(1)
    const groceries = await run('query_transactions', {
      category: 'groceries',
      from: '2026-09-01',
    })
    expect(groceries).toMatchObject({ count: 2, total: '-180.00' })
    expect((groceries.items as unknown[])[0]).toEqual({
      id: 'm1',
      date: '2026-10-05',
      description: 'Mercado Sol',
      amount: '-100.00',
      currency: 'BRL',
      category: 'Groceries',
      entity: 'PF',
      note: 'weekly',
      transfer: false,
    })
    const income = await run('query_transactions', { direction: 'in' })
    expect(income).toMatchObject({ count: 1 })
    await expect(
      run('query_transactions', { category: 'Gadgets' }),
    ).rejects.toThrow('Unknown category')
  })

  it('summarizes and compares periods without transfers', async () => {
    const { run } = await toolsFor('PF')
    const summary = await run('summarize_period', {
      from: '2026-10-01',
      to: '2026-10-31',
    })
    expect(summary).toEqual({
      from: '2026-10-01',
      to: '2026-10-31',
      count: 3,
      income: '7000.00',
      expenses: '105.00',
      net: '6895.00',
      topCategories: [
        { category: 'Groceries', spent: '100.00' },
        { category: 'Uncategorized', spent: '5.00' },
      ],
    })
    const compared = await run('compare_categories', {
      from: '2026-10-01',
      to: '2026-10-31',
      compareFrom: '2026-09-01',
      compareTo: '2026-09-30',
    })
    expect(compared).toEqual([
      {
        category: 'Groceries',
        spent: '100.00',
        comparedSpent: '80.00',
        change: '20.00',
      },
      {
        category: 'Uncategorized',
        spent: '5.00',
        comparedSpent: '0.00',
        change: '5.00',
      },
      {
        category: 'retired-category',
        spent: '0.00',
        comparedSpent: '3.00',
        change: '-3.00',
      },
    ])
  })

  it('lists bills and balances for the scope only', async () => {
    const personal = await toolsFor('PF')
    const bills = (await personal.run('list_bills', {})) as unknown as Array<
      Record<string, unknown>
    >
    expect(bills.map(b => b.id)).toEqual(['b-paid', 'b-pf'])
    const open = (await personal.run('list_bills', {
      status: 'OPEN',
    })) as unknown as unknown[]
    expect(open).toHaveLength(1)
    const worth = await personal.run('net_worth_snapshot')
    expect(worth).toMatchObject({
      available: true,
      cash: '100.00',
      investments: '5000.00',
      creditCards: '-300.00',
      total: '4800.00',
    })
    const everything = await toolsFor('ALL')
    const all = (await everything.run('list_bills')) as unknown as unknown[]
    expect(all).toHaveLength(3)
  })

  it('says when there is no balance to report', async () => {
    const deps = fullDeps()
    const tools = makeChatTools(deps)({
      tenantId: TENANT,
      threadId: 'th1',
      scope: 'PJ',
      propose: async () => ({}) as ChatAction,
    })
    const snapshot = tools.find(tool => tool.name === 'net_worth_snapshot')
    expect(await snapshot?.run({})).toEqual({ available: false })
  })

  it('explains a charge by id or by text', async () => {
    const { run } = await toolsFor('PF')
    const byId = await run('explain_charge', { transactionId: 'm1' })
    expect(byId).toMatchObject({
      categorizedBy: 'RULE',
      confidence: 1,
      sameMerchant: {
        count: 2,
        average: '-90.00',
        firstSeen: '2026-09-05',
      },
    })
    const byText = await run('explain_charge', { search: 'pix' })
    expect(byText).toMatchObject({
      transaction: { id: 'pix' },
      sameMerchant: { count: 0, average: '0.00', firstSeen: null },
    })
    await expect(
      run('explain_charge', { transactionId: 'income' }),
    ).rejects.toThrow('Transaction was not found.')
    await expect(run('explain_charge', {})).rejects.toThrow(
      'Give a transactionId or a search text.',
    )
  })
})

describe('chat side-effect tools', () => {
  it('only proposes, with the target the server resolved', async () => {
    const { deps, proposals, run, id } = await toolsFor('PF')
    await deps.chat.saveAttachment({
      id: 'att1',
      tenantId: TENANT,
      threadId: 'th1',
      messageId: 'msg1',
      fileName: 'bill.pdf',
      mimeType: 'application/pdf',
      size: 3,
      createdAt: NOW,
      bytes: new Uint8Array([1, 2, 3]),
    })
    await deps.chat.saveAttachment({
      id: 'att2',
      tenantId: TENANT,
      threadId: 'other',
      messageId: 'msg2',
      fileName: 'x.pdf',
      mimeType: 'application/pdf',
      size: 3,
      createdAt: NOW,
      bytes: new Uint8Array([1]),
    })
    expect(
      await run('create_bill_from_attachment', { attachmentId: 'att1' }),
    ).toMatchObject({ status: 'PENDING_CONFIRMATION', actionId: 'act-1' })
    await expect(
      run('create_bill_from_attachment', { attachmentId: 'att2' }),
    ).rejects.toThrow('Attachment was not found.')
    await run('pay_bill', { billId: 'b-pf' })
    await expect(run('pay_bill', { billId: 'b-pj' })).rejects.toThrow(
      'Bill was not found.',
    )
    await expect(run('pay_bill', { billId: 'b-paid' })).rejects.toThrow(
      'already settled',
    )
    await run('create_categorization_rule', {
      pattern: 'Mercado Sol',
      category: 'Groceries',
    })
    await expect(
      run('create_categorization_rule', { pattern: '123', category: 'Fuel' }),
    ).rejects.toThrow('The pattern needs a merchant name.')
    expect(proposals).toEqual([
      {
        tool: 'CREATE_BILL_FROM_ATTACHMENT',
        entity: 'PF',
        needsEntity: false,
        target: { attachmentId: 'att1' },
        details: { fileName: 'bill.pdf' },
      },
      {
        tool: 'PAY_BILL',
        entity: 'PF',
        needsEntity: false,
        target: { billId: 'b-pf' },
        details: {
          payee: 'Energy',
          amount: { cents: 12345, currency: 'BRL' },
          dueDate: '2026-10-20',
        },
      },
      {
        tool: 'CREATE_CATEGORY_RULE',
        entity: 'PF',
        needsEntity: false,
        target: { categoryId: id('groceries'), pattern: 'mercado sol' },
        details: { pattern: 'mercado sol', category: 'Groceries' },
      },
    ])
  })

  it('asks for the entity in a consolidated chat and invoices only company income', async () => {
    const { deps, proposals, run } = await toolsFor('ALL')
    await deps.chat.saveAttachment({
      id: 'att1',
      tenantId: TENANT,
      threadId: 'th1',
      messageId: 'msg1',
      fileName: 'bill.pdf',
      mimeType: 'application/pdf',
      size: 3,
      createdAt: NOW,
      bytes: new Uint8Array([1, 2, 3]),
    })
    await run('create_bill_from_attachment', { attachmentId: 'att1' })
    await run('pay_bill', { billId: 'b-paid' }).catch(() => null)
    await run('draft_invoice', { transactionId: 'income' })
    await expect(
      run('draft_invoice', { transactionId: 'billed' }),
    ).rejects.toThrow('Only a company income')
    await expect(
      run('draft_invoice', { transactionId: 'salary' }),
    ).rejects.toThrow('Only a company income')
    await expect(
      run('draft_invoice', { transactionId: 'gone' }),
    ).rejects.toThrow('Transaction was not found.')
    expect(proposals.map(p => [p.tool, p.entity, p.needsEntity])).toEqual([
      ['CREATE_BILL_FROM_ATTACHMENT', null, true],
      ['DRAFT_INVOICE', 'PJ', false],
    ])
    expect(proposals[1]?.details).toEqual({
      payer: 'Client Inc',
      amount: { cents: 900000, currency: 'BRL' },
      dueDate: '2026-10-04',
    })
    const personal = await toolsFor('PF')
    await expect(
      personal.run('draft_invoice', { transactionId: 'income' }),
    ).rejects.toThrow('Transaction was not found.')
  })

  it('shows the receipt of a paid bill as a card that is already done', async () => {
    const { deps, proposals, run } = await toolsFor('PF')
    await deps.bills.save(
      bill({ id: 'b-rent', entityId: 'pf', status: 'PAID', payee: 'Rent' }),
    )
    expect(await run('show_receipt', { billId: 'b-rent' })).toEqual({
      status: 'SHOWN',
      instruction:
        'The receipt card is in the app. Tell the user they can open or share it there.',
    })
    await run('show_receipt', { billId: 'b-paid' })
    await expect(run('show_receipt', { billId: 'b-pf' })).rejects.toThrow(
      'not paid',
    )
    await expect(run('show_receipt', { billId: 'b-pj' })).rejects.toThrow(
      'Bill was not found.',
    )
    expect(proposals[0]).toEqual({
      tool: 'SHOW_RECEIPT',
      entity: 'PF',
      needsEntity: false,
      status: 'CONFIRMED',
      result: {
        billId: 'b-rent',
        billStatus: null,
        invoiceId: null,
        ruleId: null,
        updated: null,
        contactId: null,
      },
      resolvedAt: deps.clock.now(),
      target: { billId: 'b-rent' },
      details: { payee: 'Rent', amount: { cents: 12345, currency: 'BRL' } },
    })
    expect(proposals[1]?.details.payee).toBeNull()
  })

  it('proposes paying a pasted Pix code with the amount the capture will pay', async () => {
    const { deps, proposals, run } = await toolsFor('PF')
    const location = 'pix.example.com/qr/v2/cobv/chat1'
    const broken = 'pix.example.com/qr/v2/cobv/broken'
    deps.pixLocations = new FakePixLocationResolver({
      [location]: {
        amount: Money.of(12345),
        dueDate: '2026-10-25',
        key: null,
        payee: 'Fornecedor Exemplo Ltda',
        txid: 'chat1',
      },
      [broken]: new Error('down'),
    })
    const fixed = encodeBrCode({
      key: 'store@example.com',
      merchantName: 'Loja Exemplo',
      merchantCity: 'SAO PAULO',
      amount: Money.of(2977),
    })
    const directory = new FakeRecipientDirectory({
      [fixed]: {
        name: 'Loja Exemplo Comercio Ltda',
        taxId: '11.222.333/0001-81',
        bank: 'Banco Exemplo',
      },
      [dynamicPix(location)]: new Error('down'),
    })
    deps.recipientDirectory = directory
    expect(
      await run('pay_pix_code', { code: ` ${fixed} `, amount: 1 }),
    ).toMatchObject({ status: 'PENDING_CONFIRMATION', actionId: 'act-1' })
    await run('pay_pix_code', { code: PIX_NO_AMOUNT, amount: 50 })
    await run('pay_pix_code', { code: dynamicPix(location) })
    await expect(
      run('pay_pix_code', { code: fixed.slice(0, -1) }),
    ).rejects.toThrow('not a valid Pix copy and paste code')
    await expect(run('pay_pix_code', { code: PIX_NO_AMOUNT })).rejects.toThrow(
      'This code has no amount',
    )
    await expect(
      run('pay_pix_code', { code: dynamicPix(broken) }),
    ).rejects.toThrow('This code has no amount')
    expect(proposals).toEqual([
      {
        tool: 'PAY_BILL',
        entity: 'PF',
        needsEntity: false,
        target: { pixCode: fixed, payee: 'Loja Exemplo', amountCents: '2977' },
        details: {
          payee: 'Loja Exemplo',
          amount: { cents: 2977, currency: 'BRL' },
          dueDate: NOW.toISOString().slice(0, 10),
          recipient: {
            name: 'Loja Exemplo Comercio Ltda',
            taxId: '11.222.333/0001-81',
            bank: 'Banco Exemplo',
            verified: true,
          },
        },
      },
      expect.objectContaining({
        target: expect.objectContaining({
          pixCode: PIX_NO_AMOUNT,
          amountCents: '5000',
        }),
      }),
      expect.objectContaining({
        target: {
          pixCode: dynamicPix(location),
          payee: 'Fornecedor Exemplo Ltda',
          amountCents: '12345',
          dueDate: '2026-10-25',
        },
        details: {
          payee: 'Fornecedor Exemplo Ltda',
          amount: { cents: 12345, currency: 'BRL' },
          dueDate: '2026-10-25',
          recipient: {
            name: 'Fornecedor Exemplo Ltda',
            taxId: null,
            bank: null,
            verified: false,
          },
        },
      }),
    ])
    expect(directory.lookups[0]).toEqual({
      query: fixed,
      scope: { tenantId: TENANT, entityId: 'pf' },
    })
    const consolidated = await toolsFor('ALL')
    consolidated.deps.recipientDirectory = directory
    await consolidated.run('pay_pix_code', { code: fixed })
    expect(directory.lookups.at(-1)?.scope).toEqual({ tenantId: TENANT })
    expect(consolidated.proposals[0]).toMatchObject({
      entity: null,
      needsEntity: true,
    })
  })

  it('proposes paying a pasted barcode with the beneficiary the registry names', async () => {
    const { deps, proposals, run } = await toolsFor('PF')
    const directory = new FakeRecipientDirectory({
      [BOLETO_LINE]: CONDO,
      [TAX_LINE]: new Error('down'),
    })
    deps.recipientDirectory = directory
    expect(await run('pay_barcode', { code: BOLETO_LINE })).toMatchObject({
      status: 'PENDING_CONFIRMATION',
      recipient: { ...CONDO, verified: true },
    })
    await run('pay_barcode', { code: TAX_BARCODE, amount: 1 })
    await run('pay_barcode', { code: REFERENCE_BARCODE, amount: 30 })
    await expect(
      run('pay_barcode', { code: REFERENCE_BARCODE }),
    ).rejects.toThrow('shows no amount')
    await expect(run('pay_barcode', { code: PIX_NO_AMOUNT })).rejects.toThrow(
      'use pay_pix_code',
    )
    await expect(run('pay_barcode', { code: '123' })).rejects.toThrow(
      'not a valid boleto barcode',
    )
    await expect(
      run('pay_barcode', { code: UNDATED_TAX_BARCODE }),
    ).rejects.toThrow('shows no due date')
    await run('pay_barcode', {
      code: UNDATED_TAX_BARCODE,
      dueDate: '2026-10-21',
    })
    expect(proposals).toEqual([
      {
        tool: 'PAY_BILL',
        entity: 'PF',
        needsEntity: false,
        target: {
          paymentCode: BOLETO_BARCODE,
          amountCents: '12345',
          dueDate: '2026-10-20',
        },
        details: {
          payee: 'Condominio Exemplo',
          amount: { cents: 12345, currency: 'BRL' },
          dueDate: '2026-10-20',
          recipient: { ...CONDO, verified: true },
        },
      },
      expect.objectContaining({
        target: {
          paymentCode: TAX_BARCODE,
          amountCents: '15000',
          dueDate: '2026-10-20',
        },
        details: {
          payee: null,
          amount: { cents: 15000, currency: 'BRL' },
          dueDate: '2026-10-20',
          recipient: {
            name: 'Unknown',
            taxId: null,
            bank: null,
            verified: false,
          },
        },
      }),
      expect.objectContaining({
        target: {
          paymentCode: REFERENCE_BARCODE,
          amountCents: '3000',
          dueDate: '2026-10-20',
        },
      }),
      expect.objectContaining({
        target: {
          paymentCode: UNDATED_TAX_BARCODE,
          amountCents: '15000',
          dueDate: '2026-10-21',
        },
        details: expect.objectContaining({ dueDate: '2026-10-21' }),
      }),
    ])
    expect(directory.lookups[0]).toEqual({
      query: BOLETO_LINE,
      scope: { tenantId: TENANT, entityId: 'pf' },
    })
  })

  it('reads an attached bill before proposing to pay it', async () => {
    const { deps, proposals, run } = await toolsFor('PF')
    const pix = encodeBrCode({
      key: 'store@example.com',
      merchantName: 'Loja Exemplo',
      merchantCity: 'SAO PAULO',
      amount: Money.of(2977),
    })
    for (const id of ['boleto', 'pix', 'guide', 'blank']) {
      await deps.chat.saveAttachment({
        id,
        tenantId: TENANT,
        threadId: 'th1',
        messageId: 'msg1',
        fileName: `${id}.pdf`,
        mimeType: 'application/pdf',
        size: 1,
        createdAt: NOW,
        bytes: new Uint8Array([1]),
      })
    }
    deps.recipientDirectory = new FakeRecipientDirectory({
      [BOLETO_LINE]: CONDO,
    })
    deps.documentText = new FakeDocumentTextReader(`Pague ${BOLETO_LINE}`)
    deps.llm.enqueueObject(reading({ payee: 'Condominio do Edificio' }))
    await run('pay_bill_from_attachment', { attachmentId: 'boleto' })
    deps.documentText = new FakeDocumentTextReader(null)
    deps.llm.enqueueObject(reading({ pixCode: pix }))
    await run('pay_bill_from_attachment', { attachmentId: 'pix' })
    deps.llm
      .enqueueObject(
        reading({ paymentCode: REFERENCE_BARCODE, dueDate: '2026-11-05' }),
      )
      .enqueueObject(reading({ paymentCode: REFERENCE_BARCODE, amount: 45.9 }))
    await expect(
      run('pay_bill_from_attachment', { attachmentId: 'guide' }),
    ).rejects.toThrow('shows no amount')
    await run('pay_bill_from_attachment', { attachmentId: 'guide' })
    deps.llm
      .enqueueObject(
        reading({ paymentCode: UNDATED_TAX_BARCODE, dueDate: '2026-11-05' }),
      )
      .enqueueObject(reading({ paymentCode: UNDATED_TAX_BARCODE }))
      .enqueueObject(reading({ paymentCode: UNDATED_TAX_BARCODE }))
    await run('pay_bill_from_attachment', { attachmentId: 'guide' })
    await expect(
      run('pay_bill_from_attachment', { attachmentId: 'guide' }),
    ).rejects.toThrow('shows no due date')
    await run('pay_bill_from_attachment', {
      attachmentId: 'guide',
      dueDate: '2026-11-06',
    })
    deps.llm.enqueueObject(reading({}))
    await expect(
      run('pay_bill_from_attachment', { attachmentId: 'blank' }),
    ).rejects.toThrow('No payment code was found')
    await expect(
      run('pay_bill_from_attachment', { attachmentId: 'missing' }),
    ).rejects.toThrow('Attachment was not found.')
    expect(proposals).toEqual([
      expect.objectContaining({
        target: {
          paymentCode: BOLETO_BARCODE,
          payee: 'Condominio do Edificio',
          amountCents: '12345',
          dueDate: '2026-10-20',
        },
        details: expect.objectContaining({
          payee: 'Condominio do Edificio',
          dueDate: '2026-10-20',
          recipient: { ...CONDO, verified: true },
        }),
      }),
      expect.objectContaining({
        target: { pixCode: pix, payee: 'Loja Exemplo', amountCents: '2977' },
        details: expect.objectContaining({ dueDate: '2026-10-08' }),
      }),
      expect.objectContaining({
        target: {
          paymentCode: REFERENCE_BARCODE,
          amountCents: '4590',
          dueDate: '2026-10-20',
        },
        details: expect.objectContaining({ dueDate: '2026-10-20' }),
      }),
      expect.objectContaining({
        target: expect.objectContaining({ dueDate: '2026-11-05' }),
        details: expect.objectContaining({ dueDate: '2026-11-05' }),
      }),
      expect.objectContaining({
        target: expect.objectContaining({ dueDate: '2026-11-06' }),
      }),
    ])
  })

  it('follows the stored bill, its plan and the auto debit of its payee', async () => {
    const { deps, run } = await toolsFor('PF', [new FakePaymentRail('ASAAS')])
    const code = BOLETO_BARCODE
    const stored = bill({ id: 'b-line', entityId: 'pf', kind: 'BOLETO', code })
    await deps.bills.save(stored)
    const paste = () => run('pay_barcode', { code: BOLETO_LINE })
    expect(await paste()).not.toHaveProperty('payByHandFrom')
    await deps.payments.savePlan(
      TENANT,
      createPaymentPlan('b-line', [
        { mode: 'ASSISTED', rail: 'ASSISTED', method: 'BOLETO' },
      ]),
    )
    expect(await paste()).toMatchObject({ payByHandFrom: ['PF'] })
    const [key] = recipientKeys(stored)
    await deps.documents.put(TENANT, AUTO_DEBIT_COLLECTION, 'rule', {
      entityId: 'pf',
      key,
    })
    expect(await paste()).not.toHaveProperty('payByHandFrom')
  })

  it('takes the due date of an undated guide from its Pix charge', async () => {
    const { deps, proposals, run } = await toolsFor('PF')
    const location = 'pix.example.com/qr/v2/cobv/guide'
    const charge = {
      amount: null,
      dueDate: '2026-10-25',
      payee: null,
      key: null,
      txid: null,
    }
    deps.pixLocations = new FakePixLocationResolver({ [location]: charge })
    await deps.chat.saveAttachment({
      id: 'guide',
      tenantId: TENANT,
      threadId: 'th1',
      messageId: 'msg1',
      fileName: 'guide.pdf',
      mimeType: 'application/pdf',
      size: 1,
      createdAt: NOW,
      bytes: new Uint8Array([1]),
    })
    deps.llm.enqueueObject(
      reading({
        paymentCode: UNDATED_TAX_BARCODE,
        pixCode: dynamicPix(location),
      }),
    )
    await run('pay_bill_from_attachment', { attachmentId: 'guide' })
    expect(proposals[0]?.details.dueDate).toBe('2026-10-25')
    deps.pixLocations = new FakePixLocationResolver({
      [location]: { ...charge, amount: Money.of(999) },
    })
    deps.llm.enqueueObject(
      reading({
        paymentCode: UNDATED_TAX_BARCODE,
        pixCode: dynamicPix(location),
        dueDate: '2026-10-21',
      }),
    )
    await run('pay_bill_from_attachment', { attachmentId: 'guide' })
    expect(proposals[1]?.target).toEqual({
      paymentCode: UNDATED_TAX_BARCODE,
      amountCents: '15000',
      dueDate: '2026-10-21',
    })
  })

  it('says which owner has to pay by hand before the user confirms', async () => {
    const { deps, run } = await toolsFor('ALL', [
      new FakePaymentRail('INTER_EMPRESAS'),
      new FakePaymentRail('ASAAS'),
    ])
    expect(await run('pay_barcode', { code: TAX_BARCODE })).toMatchObject({
      status: 'PENDING_CONFIRMATION',
      payByHandFrom: ['PF'],
      instruction: expect.stringContaining('bank app'),
    })
    expect(await run('pay_barcode', { code: BOLETO_LINE })).not.toHaveProperty(
      'payByHandFrom',
    )
    const pix = { name: 'Ana', pixKey: 'ana@example.com', amount: 10 }
    expect(await run('send_pix', pix)).not.toHaveProperty('payByHandFrom')
    expect(await run('pay_bill', { billId: 'b-pf' })).not.toHaveProperty(
      'payByHandFrom',
    )
    const assisted = bill({ id: 'b-hand', entityId: 'pf', status: 'ASSISTED' })
    await deps.bills.save(assisted)
    expect(await run('pay_bill', { billId: 'b-hand' })).toMatchObject({
      payByHandFrom: ['PF'],
    })
    deps.settings.settings = { ...deps.settings.settings, killSwitch: true }
    expect(await run('pay_bill', { billId: 'b-pf' })).toMatchObject({
      payByHandFrom: ['PF'],
    })
    expect(await run('send_pix', pix)).toMatchObject({
      payByHandFrom: ['PF', 'PJ'],
    })
    const sent = bill({ id: 'b-sent', entityId: 'pf', status: 'PROCESSING' })
    await deps.bills.save(sent)
    expect(await run('pay_bill', { billId: 'b-sent' })).not.toHaveProperty(
      'payByHandFrom',
    )
    await deps.payments.addAttempt(TENANT, {
      id: 'a1',
      billId: 'b-pf',
      stepIndex: 0,
      rail: 'ASAAS',
      mode: 'AUTOMATIC',
      method: 'BOLETO',
      amount: Money.of(12345),
      outcome: 'SUBMITTED',
      reason: null,
      externalId: 'x1',
      idempotencyKey: 'b-pf:0:BOLETO',
      at: NOW,
    })
    expect(await run('pay_bill', { billId: 'b-pf' })).not.toHaveProperty(
      'payByHandFrom',
    )
  })
})
