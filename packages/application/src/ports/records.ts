import {
  type Budget,
  type Category,
  type CategoryRule,
  type EntityKind,
  type PixContact,
  type LocalDate,
  type Money,
  type Transaction,
} from '@cashdeck/domain'
import { type Page, type PageRequest } from '@/ports/repositories'

export type InstitutionBranding = {
  connectorId: number | null
  imageUrl: string | null
  primaryColor: string | null
}

export type Institution = {
  id: string
  tenantId: string
  name: string
  manual: boolean
  // The link that opens this bank's app, set by configuration per tenant.
  appLink?: string | null
} & Partial<InstitutionBranding>

export interface InstitutionRepository {
  findById(tenantId: string, id: string): Promise<Institution | null>
  list(tenantId: string): Promise<Institution[]>
  // Returns the stored institution with that name, or saves the candidate;
  // a candidate with a logo refreshes the stored branding.
  ensure(candidate: Institution): Promise<Institution>
}

export type TransactionFilter = {
  accountIds?: readonly string[]
  from?: LocalDate
  to?: LocalDate
  categoryId?: string
  uncategorized?: boolean
  // Case-insensitive substring of the description or the note.
  search?: string
  provisional?: boolean
}

export interface TransactionRepository {
  save(transaction: Transaction): Promise<void>
  // Inserts the ones not stored yet, by account and external id, and returns
  // how many; a stored one only takes the merchant, counterparty, bank
  // category and installment it lacks.
  saveNew(transactions: readonly Transaction[]): Promise<number>
  findById(tenantId: string, id: string): Promise<Transaction | null>
  list(
    tenantId: string,
    filter: TransactionFilter,
    page: PageRequest,
  ): Promise<Page<Transaction>>
  all(tenantId: string, filter: TransactionFilter): Promise<Transaction[]>
  // Links a line to a transfer in one conditional write; false means another
  // transfer already holds it.
  claimForTransfer(
    tenantId: string,
    id: string,
    transferId: string,
  ): Promise<boolean>
  delete(tenantId: string, id: string): Promise<void>
}

export type Connection = {
  id: string
  tenantId: string
  entityId: string
  institutionId: string
  provider: string
  itemId: string
  status: string
  lastSyncAt: Date | null
}

export interface ConnectionRepository {
  save(connection: Connection): Promise<void>
  findById(tenantId: string, id: string): Promise<Connection | null>
  findByItemId(
    tenantId: string,
    provider: string,
    itemId: string,
  ): Promise<Connection | null>
  list(tenantId: string): Promise<Connection[]>
  delete(tenantId: string, id: string): Promise<void>
}

// A closed card bill; an issuer that reports none leaves the history empty.
export type CardBill = {
  id: string
  tenantId: string
  accountId: string
  externalId: string | null
  closesOn: LocalDate | null
  dueOn: LocalDate
  total: Money
  minimum: Money | null
}

export interface CardBillRepository {
  // One bill per card and due date; a known one is overwritten.
  saveAll(bills: readonly CardBill[]): Promise<void>
  list(tenantId: string, accountIds: readonly string[]): Promise<CardBill[]>
}

export const RECURRENCE_STATUSES = ['CONFIRMED', 'DISMISSED'] as const
export type RecurrenceStatus = (typeof RECURRENCE_STATUSES)[number]

// A charge the user confirmed as recurring, or a suggestion they dismissed.
export type Recurrence = {
  id: string
  tenantId: string
  entityId: string
  key: string
  name: string
  amount: Money
  dayOfMonth: number
  status: RecurrenceStatus
  lastSeenOn: LocalDate | null
}

export interface RecurrenceRepository {
  list(tenantId: string): Promise<Recurrence[]>
  findById(tenantId: string, id: string): Promise<Recurrence | null>
  // One per entity and key; a known one is overwritten and keeps its id.
  save(recurrence: Recurrence): Promise<Recurrence>
}

export const TRANSFER_KINDS = [
  'PROFIT_DISTRIBUTION',
  'PRO_LABORE',
  'CAPITAL_CONTRIBUTION',
] as const
export type TransferKind = (typeof TRANSFER_KINDS)[number]

export const TRANSFER_DIRECTIONS: Readonly<
  Record<TransferKind, { from: EntityKind; to: EntityKind }>
> = {
  PROFIT_DISTRIBUTION: { from: 'PJ', to: 'PF' },
  PRO_LABORE: { from: 'PJ', to: 'PF' },
  CAPITAL_CONTRIBUTION: { from: 'PF', to: 'PJ' },
}

export type InternalTransfer = {
  id: string
  tenantId: string
  kind: TransferKind
  amount: Money
  at: Date
  rail: string
  fromAccountId: string
  toAccountId: string
  document: string | null
}

export interface TransferRepository {
  save(transfer: InternalTransfer): Promise<void>
  findById(tenantId: string, id: string): Promise<InternalTransfer | null>
  list(
    tenantId: string,
    range: { from: Date; to: Date },
  ): Promise<InternalTransfer[]>
}

export const INVOICE_STATUSES = [
  'DRAFT',
  'PROCESSING',
  'ISSUED',
  'REJECTED',
  'CANCELLED',
] as const
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number]

// Sent with a foreign client that has no tax id, which the national DPS needs.
export type ClientAddress = {
  street: string
  number: string
  complement: string | null
  district: string
  city: string
  state: string
  postalCode: string
}

export type InvoiceClient = {
  id: string
  tenantId: string
  entityId: string
  name: string
  taxId: string | null
  country: string
  address: ClientAddress | null
}

// Series and number of the DPS, reserved by the application before sending.
export type DpsNumber = { series: string; number: number }

// What the fiscal check read; a draft whose fields here changed is not numbered.
export type DpsReservationGuard = {
  serviceCode: string
  competence: string
  isExport: boolean
  currency: string
  brlAmountCents: number | null
}

export type Invoice = {
  id: string
  tenantId: string
  entityId: string
  clientId: string
  templateId: string | null
  issuer: string
  externalId: string | null
  number: string | null
  status: InvoiceStatus
  amount: Money
  // BRL per unit of a foreign currency invoice.
  fxRate: number | null
  // The BRL actually received for a foreign currency invoice, as typed.
  brlAmountCents: number | null
  isExport: boolean
  competence: string
  issueOn: LocalDate
  description: string
  serviceCode: string
  pdfUrl: string | null
  xmlUrl: string | null
  cancelReason?: string | null
  dps?: DpsNumber | null
  createdAt: Date
}

export const INVOICE_FILE_KINDS = ['PDF', 'XML'] as const
export type InvoiceFileKind = (typeof INVOICE_FILE_KINDS)[number]

export type InvoiceFile = {
  tenantId: string
  invoiceId: string
  kind: InvoiceFileKind
  fileName: string
  mimeType: string
  size: number
  bytes: Uint8Array
  createdAt: Date
}

export const TEMPLATE_BILLING = ['FIXED', 'HOURLY'] as const
export type TemplateBilling = (typeof TEMPLATE_BILLING)[number]

// An hourly template stores the rate in `amount` and the hours of each cycle.
export type InvoiceTemplate = {
  id: string
  tenantId: string
  entityId: string
  clientId: string
  serviceCode: string
  description: string
  amount: Money
  billing: TemplateBilling
  hours: number | null
  dayOfMonth: number
  active: boolean
}

export type InvoiceFilter = {
  entityId?: string
  status?: InvoiceStatus
  competenceFrom?: string
  competenceTo?: string
}

export interface InvoiceRepository {
  save(invoice: Invoice): Promise<void>
  findById(tenantId: string, id: string): Promise<Invoice | null>
  list(
    tenantId: string,
    filter: InvoiceFilter,
    page: PageRequest,
  ): Promise<Page<Invoice>>
  all(tenantId: string, filter: InvoiceFilter): Promise<Invoice[]>
  findClient(tenantId: string, id: string): Promise<InvoiceClient | null>
  findClientByName(
    tenantId: string,
    entityId: string,
    name: string,
  ): Promise<InvoiceClient | null>
  findClientByTaxId(
    tenantId: string,
    entityId: string,
    taxId: string,
  ): Promise<InvoiceClient | null>
  saveClient(client: InvoiceClient): Promise<void>
  // Writes the content only while the row is a DRAFT with no DPS number.
  saveDraft(invoice: Invoice): Promise<boolean>
  // Returns the invoice's reservation when it has one; save never writes it.
  // Null: the draft no longer holds what the caller checked, nothing reserved.
  reserveDpsNumber(
    tenantId: string,
    invoiceId: string,
    series: string,
    expected: DpsReservationGuard,
  ): Promise<DpsNumber | null>
  findByExternalId(
    tenantId: string,
    externalId: string,
  ): Promise<Invoice | null>
  saveFile(file: InvoiceFile): Promise<void>
  findFile(
    tenantId: string,
    invoiceId: string,
    kind: InvoiceFileKind,
  ): Promise<InvoiceFile | null>
  saveTemplate(template: InvoiceTemplate): Promise<void>
  findTemplate(tenantId: string, id: string): Promise<InvoiceTemplate | null>
  listTemplates(tenantId: string, entityId: string): Promise<InvoiceTemplate[]>
  deleteTemplate(tenantId: string, id: string): Promise<void>
}

export type BudgetLimit = {
  categoryId: string
  categoryName: string
  limit: Money
}

export interface BudgetRepository {
  // Named by category, with the carried leftover in the limit.
  list(
    tenantId: string,
    entityId: string,
    month: string,
  ): Promise<BudgetLimit[]>
  listMonth(
    tenantId: string,
    entityId: string,
    month: string,
  ): Promise<Budget[]>
  findById(tenantId: string, id: string): Promise<Budget | null>
  save(budget: Budget): Promise<void>
  delete(tenantId: string, id: string): Promise<void>
}

export type AttachmentMeta = {
  id: string
  tenantId: string
  billId: string
  fileName: string
  mimeType: string
  size: number
  createdAt: Date
}

export type Attachment = AttachmentMeta & { bytes: Uint8Array }

export interface AttachmentRepository {
  save(attachment: Attachment): Promise<void>
  list(tenantId: string, billId: string): Promise<AttachmentMeta[]>
  find(tenantId: string, id: string): Promise<Attachment | null>
}

// Small per-tenant documents: settings and drafts that are read whole.
export interface DocumentStore {
  get<T>(tenantId: string, collection: string, id: string): Promise<T | null>
  put<T>(
    tenantId: string,
    collection: string,
    id: string,
    data: T,
  ): Promise<void>
  list<T>(tenantId: string, collection: string): Promise<T[]>
  delete(tenantId: string, collection: string, id: string): Promise<void>
}

export interface CategoryRepository {
  list(tenantId: string): Promise<Category[]>
  findById(tenantId: string, id: string): Promise<Category | null>
  save(category: Category): Promise<void>
  listRules(tenantId: string): Promise<CategoryRule[]>
  saveRule(rule: CategoryRule): Promise<void>
  deleteRule(tenantId: string, id: string): Promise<void>
}

// People the user sends Pix to, so the next transfer needs only a name.
export interface PixContactRepository {
  list(tenantId: string): Promise<PixContact[]>
  findById(tenantId: string, id: string): Promise<PixContact | null>
  save(contact: PixContact): Promise<void>
  delete(tenantId: string, id: string): Promise<void>
}
