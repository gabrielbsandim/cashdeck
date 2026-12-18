import {
  type Budget,
  budgetAvailable,
  type Category,
  type CategoryRule,
  Money,
  type PixContact,
  type Transaction,
} from '@cashdeck/domain'
import { NotFoundError } from '@/errors/errors'
import { type Page, type PageRequest } from '@/ports/repositories'
import {
  type Attachment,
  type AttachmentMeta,
  type AttachmentRepository,
  type BudgetLimit,
  type BudgetRepository,
  type CardBill,
  type CardBillRepository,
  type CategoryRepository,
  type Connection,
  type ConnectionRepository,
  type DocumentStore,
  type Institution,
  type InstitutionRepository,
  type InternalTransfer,
  type DpsNumber,
  type DpsReservationGuard,
  type Invoice,
  type InvoiceClient,
  type InvoiceFile,
  type InvoiceFileKind,
  type InvoiceFilter,
  type InvoiceRepository,
  type InvoiceTemplate,
  type PixContactRepository,
  type Recurrence,
  type RecurrenceRepository,
  type TransactionFilter,
  type TransactionRepository,
  type TransferRepository,
} from '@/ports/records'

const key = (tenantId: string, id: string) => `${tenantId}:${id}`

function paginate<T>(rows: T[], page: PageRequest): Page<T> {
  const start = Number(page.cursor ?? 0)
  const items = rows.slice(start, start + page.limit)
  const end = start + items.length
  return { items, nextCursor: end < rows.length ? String(end) : null }
}

class TenantMap<T extends { tenantId: string; id: string }> {
  protected readonly rows = new Map<string, T>()

  async save(row: T): Promise<void> {
    this.rows.set(key(row.tenantId, row.id), row)
  }

  async findById(tenantId: string, id: string): Promise<T | null> {
    return this.rows.get(key(tenantId, id)) ?? null
  }

  protected of(tenantId: string): T[] {
    return [...this.rows.values()].filter(row => row.tenantId === tenantId)
  }

  rowsOf(tenantId: string): T[] {
    return this.of(tenantId)
  }
}

export class InMemoryInstitutionRepository
  extends TenantMap<Institution>
  implements InstitutionRepository
{
  async list(tenantId: string): Promise<Institution[]> {
    return this.of(tenantId)
  }

  async ensure(candidate: Institution): Promise<Institution> {
    const existing = this.of(candidate.tenantId).find(
      row => row.name === candidate.name,
    )
    if (!existing) {
      await this.save(candidate)
      return candidate
    }
    if (!candidate.imageUrl) {
      return existing
    }
    const branded = {
      ...existing,
      connectorId: candidate.connectorId ?? null,
      imageUrl: candidate.imageUrl,
      primaryColor: candidate.primaryColor ?? null,
    }
    await this.save(branded)
    return branded
  }
}

export class InMemoryRecurrenceRepository implements RecurrenceRepository {
  private readonly rows = new TenantMap<Recurrence>()

  async list(tenantId: string): Promise<Recurrence[]> {
    return this.rows.rowsOf(tenantId)
  }

  async findById(tenantId: string, id: string): Promise<Recurrence | null> {
    return this.rows.findById(tenantId, id)
  }

  async save(recurrence: Recurrence): Promise<Recurrence> {
    const known = this.rows
      .rowsOf(recurrence.tenantId)
      .find(
        row =>
          row.entityId === recurrence.entityId && row.key === recurrence.key,
      )
    const stored = { ...recurrence, id: known?.id ?? recurrence.id }
    await this.rows.save(stored)
    return stored
  }
}

export class InMemoryCardBillRepository implements CardBillRepository {
  private readonly rows = new Map<string, CardBill>()

  async saveAll(bills: readonly CardBill[]): Promise<void> {
    for (const bill of bills) {
      this.rows.set(`${bill.tenantId}:${bill.accountId}:${bill.dueOn}`, bill)
    }
  }

  async list(
    tenantId: string,
    accountIds: readonly string[],
  ): Promise<CardBill[]> {
    return [...this.rows.values()]
      .filter(
        bill =>
          bill.tenantId === tenantId && accountIds.includes(bill.accountId),
      )
      .sort((a, b) => b.dueOn.localeCompare(a.dueOn))
  }
}

function containsText(transaction: Transaction, search: string): boolean {
  const needle = search.toLowerCase()
  return [transaction.description, transaction.note ?? ''].some(text =>
    text.toLowerCase().includes(needle),
  )
}

function inCategory(transaction: Transaction, filter: TransactionFilter) {
  if (filter.uncategorized) {
    return transaction.categoryId === null
  }
  return !filter.categoryId || transaction.categoryId === filter.categoryId
}

function matches(transaction: Transaction, filter: TransactionFilter): boolean {
  const inAccounts =
    !filter.accountIds || filter.accountIds.includes(transaction.accountId)
  const afterFrom = !filter.from || transaction.bookedOn >= filter.from
  const beforeTo = !filter.to || transaction.bookedOn <= filter.to
  const found = !filter.search || containsText(transaction, filter.search)
  const provisional =
    filter.provisional === undefined ||
    transaction.provisional === filter.provisional
  return (
    provisional &&
    inAccounts &&
    afterFrom &&
    beforeTo &&
    found &&
    inCategory(transaction, filter)
  )
}

export class InMemoryTransactionRepository
  extends TenantMap<Transaction>
  implements TransactionRepository
{
  async saveNew(transactions: readonly Transaction[]): Promise<number> {
    let inserted = 0
    for (const candidate of transactions) {
      const stored = this.of(candidate.tenantId).find(
        row =>
          row.accountId === candidate.accountId &&
          row.externalId !== null &&
          row.externalId === candidate.externalId,
      )
      if (!stored) {
        await this.save(candidate)
        inserted += 1
        continue
      }
      await this.save({
        ...stored,
        merchant: stored.merchant ?? candidate.merchant,
        counterparty: stored.counterparty ?? candidate.counterparty,
        bankCategory: stored.bankCategory ?? candidate.bankCategory,
        installment: stored.installment ?? candidate.installment,
      })
    }
    return inserted
  }

  async list(
    tenantId: string,
    filter: TransactionFilter,
    page: PageRequest,
  ): Promise<Page<Transaction>> {
    return paginate(await this.all(tenantId, filter), page)
  }

  async all(
    tenantId: string,
    filter: TransactionFilter,
  ): Promise<Transaction[]> {
    return this.of(tenantId)
      .filter(row => matches(row, filter))
      .sort(
        (a, b) =>
          b.bookedOn.localeCompare(a.bookedOn) ||
          (b.bookedAt?.getTime() ?? -1) - (a.bookedAt?.getTime() ?? -1) ||
          a.id.localeCompare(b.id),
      )
  }

  async claimForTransfer(
    tenantId: string,
    id: string,
    transferId: string,
  ): Promise<boolean> {
    const row = this.rows.get(key(tenantId, id))
    if (!row) {
      return false
    }
    if (row.transferGroupId === null) {
      this.rows.set(key(tenantId, id), { ...row, transferGroupId: transferId })
      return true
    }
    return row.transferGroupId === transferId
  }

  async delete(tenantId: string, id: string): Promise<void> {
    this.rows.delete(key(tenantId, id))
  }
}

export class InMemoryConnectionRepository
  extends TenantMap<Connection>
  implements ConnectionRepository
{
  async findByItemId(
    tenantId: string,
    provider: string,
    itemId: string,
  ): Promise<Connection | null> {
    const found = this.of(tenantId).find(
      row => row.provider === provider && row.itemId === itemId,
    )
    return found ?? null
  }

  async list(tenantId: string): Promise<Connection[]> {
    return this.of(tenantId)
  }

  async delete(tenantId: string, id: string): Promise<void> {
    this.rows.delete(key(tenantId, id))
  }
}

export class InMemoryTransferRepository
  extends TenantMap<InternalTransfer>
  implements TransferRepository
{
  async list(
    tenantId: string,
    range: { from: Date; to: Date },
  ): Promise<InternalTransfer[]> {
    return this.of(tenantId)
      .filter(row => row.at >= range.from && row.at < range.to)
      .sort((a, b) => b.at.getTime() - a.at.getTime())
  }
}

function invoiceMatches(invoice: Invoice, filter: InvoiceFilter): boolean {
  return (
    (!filter.entityId || invoice.entityId === filter.entityId) &&
    (!filter.status || invoice.status === filter.status) &&
    (!filter.competenceFrom || invoice.competence >= filter.competenceFrom) &&
    (!filter.competenceTo || invoice.competence <= filter.competenceTo)
  )
}

export class InMemoryInvoiceRepository
  extends TenantMap<Invoice>
  implements InvoiceRepository
{
  private readonly clients = new Map<string, InvoiceClient>()
  private readonly files = new Map<string, InvoiceFile>()
  private readonly templates = new Map<string, InvoiceTemplate>()
  private readonly sequences = new Map<string, number>()

  override async save(invoice: Invoice): Promise<void> {
    const stored = this.rows.get(key(invoice.tenantId, invoice.id))
    this.rows.set(key(invoice.tenantId, invoice.id), {
      ...invoice,
      dps: stored?.dps ?? null,
    })
  }

  async saveDraft(invoice: Invoice): Promise<boolean> {
    const stored = this.rows.get(key(invoice.tenantId, invoice.id))
    if (stored?.status !== 'DRAFT' || stored.dps) {
      return false
    }
    await this.save(invoice)
    return true
  }

  async reserveDpsNumber(
    tenantId: string,
    invoiceId: string,
    series: string,
    expected: DpsReservationGuard,
  ): Promise<DpsNumber | null> {
    const invoice = this.rows.get(key(tenantId, invoiceId))
    if (!invoice) {
      throw new NotFoundError('Invoice')
    }
    if (invoice.dps) {
      return invoice.dps
    }
    const unchanged =
      invoice.serviceCode === expected.serviceCode &&
      invoice.competence === expected.competence &&
      invoice.isExport === expected.isExport &&
      invoice.amount.currency === expected.currency &&
      invoice.brlAmountCents === expected.brlAmountCents
    if (!unchanged) {
      return null
    }
    const sequence = `${tenantId}:${invoice.entityId}:${series}`
    const number = this.sequences.get(sequence) ?? 1
    this.sequences.set(sequence, number + 1)
    const dps = { series, number }
    this.rows.set(key(tenantId, invoiceId), { ...invoice, dps })
    return dps
  }

  async list(
    tenantId: string,
    filter: InvoiceFilter,
    page: PageRequest,
  ): Promise<Page<Invoice>> {
    return paginate(await this.all(tenantId, filter), page)
  }

  async all(tenantId: string, filter: InvoiceFilter): Promise<Invoice[]> {
    return this.of(tenantId)
      .filter(row => invoiceMatches(row, filter))
      .sort(
        (a, b) =>
          b.issueOn.localeCompare(a.issueOn) || a.id.localeCompare(b.id),
      )
  }

  async findClient(
    tenantId: string,
    id: string,
  ): Promise<InvoiceClient | null> {
    return this.clients.get(key(tenantId, id)) ?? null
  }

  async findClientByName(
    tenantId: string,
    entityId: string,
    name: string,
  ): Promise<InvoiceClient | null> {
    const found = [...this.clients.values()].find(
      client =>
        client.tenantId === tenantId &&
        client.entityId === entityId &&
        client.name === name,
    )
    return found ?? null
  }

  async findClientByTaxId(
    tenantId: string,
    entityId: string,
    taxId: string,
  ): Promise<InvoiceClient | null> {
    const [oldest] = [...this.clients.values()]
      .filter(
        client =>
          client.tenantId === tenantId &&
          client.entityId === entityId &&
          client.taxId === taxId,
      )
      .sort((a, b) => a.id.localeCompare(b.id))
    return oldest ?? null
  }

  async saveClient(client: InvoiceClient): Promise<void> {
    this.clients.set(key(client.tenantId, client.id), client)
  }

  async findByExternalId(
    tenantId: string,
    externalId: string,
  ): Promise<Invoice | null> {
    const found = this.of(tenantId).find(row => row.externalId === externalId)
    return found ?? null
  }

  async saveFile(file: InvoiceFile): Promise<void> {
    this.files.set(key(file.tenantId, `${file.invoiceId}:${file.kind}`), file)
  }

  async findFile(
    tenantId: string,
    invoiceId: string,
    kind: InvoiceFileKind,
  ): Promise<InvoiceFile | null> {
    return this.files.get(key(tenantId, `${invoiceId}:${kind}`)) ?? null
  }

  async saveTemplate(template: InvoiceTemplate): Promise<void> {
    this.templates.set(key(template.tenantId, template.id), template)
  }

  async findTemplate(
    tenantId: string,
    id: string,
  ): Promise<InvoiceTemplate | null> {
    return this.templates.get(key(tenantId, id)) ?? null
  }

  async listTemplates(
    tenantId: string,
    entityId: string,
  ): Promise<InvoiceTemplate[]> {
    return [...this.templates.values()]
      .filter(row => row.tenantId === tenantId && row.entityId === entityId)
      .sort((a, b) => a.dayOfMonth - b.dayOfMonth || a.id.localeCompare(b.id))
  }

  async deleteTemplate(tenantId: string, id: string): Promise<void> {
    this.templates.delete(key(tenantId, id))
  }
}

type SeededBudget = BudgetLimit & {
  tenantId: string
  entityId: string
  month: string
}

// Seeded limits keep the category name they were given; saved budgets are
// named by their category id.
export class InMemoryBudgetRepository implements BudgetRepository {
  private readonly rows = new Map<string, Budget>()
  private readonly names = new Map<string, string>()

  constructor(seed: readonly SeededBudget[] = []) {
    for (const [index, row] of seed.entries()) {
      const id = `budget-${index + 1}`
      this.names.set(id, row.categoryName)
      this.rows.set(id, {
        id,
        tenantId: row.tenantId,
        entityId: row.entityId,
        categoryId: row.categoryId,
        month: row.month,
        limit: row.limit,
        carried: Money.zero(row.limit.currency),
        rollover: false,
      })
    }
  }

  async list(
    tenantId: string,
    entityId: string,
    month: string,
  ): Promise<BudgetLimit[]> {
    const budgets = await this.listMonth(tenantId, entityId, month)
    return budgets.map(budget => ({
      categoryId: budget.categoryId,
      categoryName: this.names.get(budget.id) ?? budget.categoryId,
      limit: budgetAvailable(budget),
    }))
  }

  async listMonth(
    tenantId: string,
    entityId: string,
    month: string,
  ): Promise<Budget[]> {
    return [...this.rows.values()].filter(
      row =>
        row.tenantId === tenantId &&
        row.entityId === entityId &&
        row.month === month,
    )
  }

  async findById(tenantId: string, id: string): Promise<Budget | null> {
    const row = this.rows.get(id)
    return row?.tenantId === tenantId ? row : null
  }

  async save(budget: Budget): Promise<void> {
    this.rows.set(budget.id, budget)
  }

  async delete(tenantId: string, id: string): Promise<void> {
    if (this.rows.get(id)?.tenantId === tenantId) {
      this.rows.delete(id)
    }
  }
}

export class InMemoryAttachmentRepository
  extends TenantMap<Attachment>
  implements AttachmentRepository
{
  async list(tenantId: string, billId: string): Promise<AttachmentMeta[]> {
    return this.of(tenantId)
      .filter(row => row.billId === billId)
      .map(({ bytes: _bytes, ...meta }) => meta)
  }

  async find(tenantId: string, id: string): Promise<Attachment | null> {
    return this.findById(tenantId, id)
  }
}

export class InMemoryDocumentStore implements DocumentStore {
  private readonly rows = new Map<string, unknown>()

  private static id(tenantId: string, collection: string, id: string) {
    return `${tenantId}\u0000${collection}\u0000${id}`
  }

  async get<T>(
    tenantId: string,
    collection: string,
    id: string,
  ): Promise<T | null> {
    const found = this.rows.get(
      InMemoryDocumentStore.id(tenantId, collection, id),
    )
    return found === undefined ? null : (structuredClone(found) as T)
  }

  async put<T>(
    tenantId: string,
    collection: string,
    id: string,
    data: T,
  ): Promise<void> {
    this.rows.set(
      InMemoryDocumentStore.id(tenantId, collection, id),
      structuredClone(data),
    )
  }

  async list<T>(tenantId: string, collection: string): Promise<T[]> {
    const prefix = InMemoryDocumentStore.id(tenantId, collection, '')
    return [...this.rows.entries()]
      .filter(([id]) => id.startsWith(prefix))
      .map(([, data]) => structuredClone(data) as T)
  }

  async delete(
    tenantId: string,
    collection: string,
    id: string,
  ): Promise<void> {
    this.rows.delete(InMemoryDocumentStore.id(tenantId, collection, id))
  }
}

export class InMemoryCategoryRepository
  extends TenantMap<Category>
  implements CategoryRepository
{
  private readonly rules = new Map<string, CategoryRule>()

  async list(tenantId: string): Promise<Category[]> {
    return this.of(tenantId)
  }

  async listRules(tenantId: string): Promise<CategoryRule[]> {
    return [...this.rules.values()].filter(rule => rule.tenantId === tenantId)
  }

  async saveRule(rule: CategoryRule): Promise<void> {
    this.rules.set(key(rule.tenantId, rule.id), rule)
  }

  async deleteRule(tenantId: string, id: string): Promise<void> {
    this.rules.delete(key(tenantId, id))
  }
}

export class InMemoryPixContactRepository implements PixContactRepository {
  private readonly rows = new Map<string, PixContact>()

  async list(tenantId: string): Promise<PixContact[]> {
    return [...this.rows.values()].filter(row => row.tenantId === tenantId)
  }

  async findById(tenantId: string, id: string): Promise<PixContact | null> {
    const row = this.rows.get(id)
    return row?.tenantId === tenantId ? row : null
  }

  async save(contact: PixContact): Promise<void> {
    this.rows.set(contact.id, contact)
  }

  async delete(tenantId: string, id: string): Promise<void> {
    if (this.rows.get(id)?.tenantId === tenantId) {
      this.rows.delete(id)
    }
  }
}
