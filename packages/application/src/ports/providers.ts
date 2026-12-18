import {
  type BillKind,
  type BillSource as BillSourceKind,
  type LocalDate,
  type Money,
  type PixKey,
  type TaxRegime,
} from '@cashdeck/domain'
import { type DeviceLocale } from '@/ports/alerts'
import {
  type ProviderInvestment,
  type ProviderMovement,
} from '@/ports/investments'
import { type ClientAddress, type DpsNumber } from '@/ports/records'

export type OpenFinanceConnection = { provider: string; itemId: string }

export type ProviderCreditLine = {
  limitCents: number
  availableCents: number
  closesOn: string | null
  dueOn: string | null
  brand: string | null
}

export type ProviderAccount = {
  externalId: string
  name: string
  type: 'CHECKING' | 'SAVINGS' | 'CREDIT_CARD' | 'INVESTMENT'
  balanceCents: number
  currency: string
  numberSuffix?: string | null
  credit?: ProviderCreditLine | null
}

export type ProviderInstallment = {
  number: number
  count: number
  purchaseOn: string | null
}

export type ProviderTransaction = {
  externalId: string
  accountExternalId: string
  amountCents: number
  currency: string
  // Signed, in the account currency, for a purchase made in another one.
  accountAmountCents?: number | null
  bookedOn: string
  // ISO instant, only when the bank sends the time of day.
  bookedAt?: string | null
  description: string
  merchant?: string | null
  // CPF or CNPJ of the payee of a debit or the payer of a credit.
  counterparty?: string | null
  // The provider's category label, such as Eating out, from the card network.
  bankCategory?: string | null
  installment?: ProviderInstallment | null
  // Signed share of the card's open bill in the account currency: zero once
  // billed or for a bill payment, null when the issuer does not say.
  openBillCents?: number | null
}

// A closed card bill as the issuer reports it.
export type ProviderBill = {
  externalId: string
  closesOn: string | null
  dueOn: string
  totalCents: number
  minimumCents: number | null
  currency: string
}

// The institution behind an item, with the logo the provider hosts.
export type ProviderConnector = {
  id: number
  name: string
  imageUrl: string | null
  primaryColor: string | null
}

export type ProviderCheck = { ok: boolean; message: string | null }

export type ProviderItemStatus =
  | 'UPDATED'
  | 'UPDATING'
  | 'LOGIN_ERROR'
  | 'OUTDATED'
  | 'WAITING_USER_INPUT'

export type ProviderItem = {
  itemId: string
  institutionName: string
  status: ProviderItemStatus
  lastUpdatedAt: string | null
  connector?: ProviderConnector | null
}

export interface OpenFinanceProvider {
  getItem(itemId: string): Promise<ProviderItem>
  listAccounts(connection: OpenFinanceConnection): Promise<ProviderAccount[]>
  listTransactions(
    connection: OpenFinanceConnection,
    accountExternalId: string,
    range: { from: string; to: string },
  ): Promise<ProviderTransaction[]>
  listBills(
    connection: OpenFinanceConnection,
    accountExternalId: string,
  ): Promise<ProviderBill[]>
  // Every institution the provider can connect, to name aggregated accounts.
  listConnectors(): Promise<ProviderConnector[]>
  listInvestments(
    connection: OpenFinanceConnection,
  ): Promise<ProviderInvestment[]>
  listInvestmentMovements(
    connection: OpenFinanceConnection,
    investmentExternalId: string,
  ): Promise<ProviderMovement[]>
}

// A second feed of the same accounts that collects more often than the main
// one; what it shows is provisional until the main provider confirms it.
export type PreviewAccount = {
  externalId: string
  institutionName: string
  name: string
  type: ProviderAccount['type']
  balanceCents: number
}

export interface PreviewProvider {
  listAccounts(): Promise<PreviewAccount[]>
  listTransactions(range: {
    from: string
    to: string
  }): Promise<ProviderTransaction[]>
  // Asks the feed to collect again; what it brings is read on the next run.
  requestRefresh(): Promise<void>
}

export type ImportFile = { name: string; mimeType: string; bytes: Uint8Array }

export type StatementDraft = {
  format: string
  lines: Array<{ bookedOn: string; description: string; amountCents: number }>
  closingDate: string | null
}

export interface StatementImporter {
  readonly format: string
  canRead(file: ImportFile): boolean
  read(file: ImportFile): Promise<StatementDraft>
}

export type CapturedBill = {
  externalId: string
  paymentCode: string | null
  // Most boletos now print a Pix BR Code too; the ladder prefers it when set.
  pixCode?: string | null
  payee: string | null
  amountCents: number | null
  dueDate: string | null
  kind: BillKind | null
  // CPFs and CNPJs printed on the bill, to file a company guide under it.
  taxIds?: string[]
  // E-mail only: whether the sender passed DKIM, SPF and DMARC checks.
  senderVerified?: boolean
  // What the bill charges for, line by line, in cents.
  lines?: Array<{ description: string; cents: number }>
  // The document it was read from, kept so it can be passed on.
  file?: { fileName: string; mimeType: string; bytes: Uint8Array }
}

// The charge behind a dynamic BR Code, read from its location (field 26.25).
export type PixCharge = {
  amount: Money | null
  dueDate: LocalDate | null
  key: string | null
  payee: string | null
  txid: string | null
}

export interface PixLocationResolver {
  // Null when the location answers nothing readable; never blocks a capture.
  resolve(location: string): Promise<PixCharge | null>
}

// The account a Pix lands in, as the central bank directory names it, so the
// user sees who gets the money before confirming.
export type VerifiedPayee = {
  name: string
  taxId: string | null
  bank: string | null
}

export type RecipientDirectoryScope = { tenantId: string; entityId?: string }

export interface RecipientDirectory {
  // Null when the directory has no answer; the payee then shows as unverified.
  ownerOfKey(
    key: PixKey,
    scope: RecipientDirectoryScope,
  ): Promise<VerifiedPayee | null>
  receiverOfCode(
    payload: string,
    scope: RecipientDirectoryScope,
  ): Promise<VerifiedPayee | null>
  // The beneficiary the boleto registry names for a digitable line.
  beneficiaryOfBoleto(
    line: string,
    scope: RecipientDirectoryScope,
  ): Promise<VerifiedPayee | null>
}

// Billers often protect the PDF with digits of the owner's tax id.
export type BillOwner = { taxId: string }

export interface BillSource {
  readonly source: BillSourceKind
  fetch(
    tenantId: string,
    entityId: string,
    since: Date,
    owner?: BillOwner,
  ): Promise<CapturedBill[]>
}

// What a DPS issuer must state about the company; the setup is refused without it.
export type IssuerFiscalProfile = {
  cnpj: string
  municipalRegistration: string
  cityCode: string
  cTribNac: string
  // Brazilian service classification, 9 digits; a setup may not name one.
  nbs: string | null
  taxRegime: TaxRegime
  // Only Simples Nacional states its total rate on the DPS.
  simplesRatePercent: number | null
}

export type InvoiceDraft = {
  tenantId: string
  entityId: string
  clientName: string
  clientTaxId: string | null
  serviceCode: string
  description: string
  amountCents: number
  currency: string
  // Issuers report in BRL; a foreign currency invoice carries its converted total.
  brlAmountCents?: number | null
  export: boolean
  // From RBT12 and Fator R; null leaves the rate to the issuer settings.
  issRatePercent?: number | null
  dps?: DpsNumber | null
  competence: string
  clientCountry: string
  clientAddress?: ClientAddress | null
  // Set only for an issuer that numbers by DPS.
  fiscal?: IssuerFiscalProfile | null
}

export type IssuedInvoice = {
  externalId: string
  number: string | null
  status: 'PROCESSING' | 'ISSUED' | 'REJECTED' | 'CANCELLED'
  pdfUrl: string | null
  xmlUrl: string | null
  // Why the authority refused it, kept in the audit log.
  rejection?: InvoiceRejection | null
}

export type InvoiceRejection = { code: string; message: string }

// Whose certificate and credentials an issuer call runs under.
export type IssuerScope = { tenantId: string; entityId: string }

export interface InvoiceIssuer {
  readonly id: string
  // DPS: the application reserves the number; ISSUER: the provider numbers it.
  readonly numbering: 'DPS' | 'ISSUER'
  issue(draft: InvoiceDraft, idempotencyKey: string): Promise<IssuedInvoice>
  // Throws what issue() would refuse in the draft, before a number is reserved.
  validate?(draft: InvoiceDraft): void
  get(externalId: string, scope: IssuerScope): Promise<IssuedInvoice>
  cancel(
    externalId: string,
    reason: string,
    scope: IssuerScope,
  ): Promise<IssuedInvoice>
  // Fetches a document URL the issuer returned (PDF or XML of an invoice).
  download(url: string, scope: IssuerScope): Promise<Uint8Array>
  // For a provider that serves no PDF: renders one from the invoice XML.
  renderPdf?(
    xml: Uint8Array,
    options: { cancelled: boolean },
  ): Promise<Uint8Array>
  check(scope: IssuerScope): Promise<ProviderCheck>
}

// One NFS-e the company issued, as the national ADN distributes it.
export type DistributedNfse = {
  accessKey: string
  number: string
  competence: string
  brlCents: number
  isExport: boolean
  issuedOn: string
  // The LC 116 item, as invoices store it (01.01).
  serviceCode: string
  description: string
  // What the issuer stores as externalId while the note is still processing.
  dpsId: string | null
  // The invoiced amount of an export, when its currency is mapped.
  foreign: { currency: string; cents: number } | null
  taker: {
    name: string
    taxId: string | null
    country: string
    // Only a foreign taker carries one.
    address: ClientAddress | null
  }
}

export type NfseLot = {
  lastNsu: number
  notes: DistributedNfse[]
  cancelledKeys: string[]
}

export interface NfseDistribution {
  // The documents after nsu (exclusive) of the company with this CNPJ; the
  // scope's certificate must belong to it, since the resolver may fall back.
  after(nsu: number, scope: IssuerScope, taxId: string): Promise<NfseLot>
}

export type NotificationText = { title: string; body: string }

export type Notification = {
  tenantId: string
  type: string
  title: string
  body: string
  localized: Record<DeviceLocale, NotificationText>
  data: Record<string, string>
}

export interface Notifier {
  notify(notification: Notification): Promise<void>
}

export interface SecretVault {
  seal(plaintext: string, context: string): Promise<string>
  open(sealed: string, context: string): Promise<string>
}
