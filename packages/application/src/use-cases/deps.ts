import {
  type AlertEmitter,
  type AlertRepository,
  type DeviceTokenRepository,
} from '@/ports/alerts'
import { type ChatRepository } from '@/ports/chat'
import {
  type IndexRateRepository,
  type InvestmentRepository,
  type MarketData,
  type VehiclePrices,
} from '@/ports/investments'
import { type LlmProvider } from '@/ports/llm-provider'
import { type GoalRepository } from '@/ports/planning'
import { type RailId } from '@cashdeck/domain'
import {
  type BillSource,
  type InvoiceIssuer,
  type NfseDistribution,
  type Notifier,
  type OpenFinanceProvider,
  type RecipientDirectory,
  type PixLocationResolver,
  type PreviewProvider,
  type SecretVault,
} from '@/ports/providers'
import { type RailStatusReader } from '@/ports/rail-status'
import { type ReserveFunder } from '@/ports/reserve-funder'
import {
  type AttachmentRepository,
  type BudgetRepository,
  type CardBillRepository,
  type CategoryRepository,
  type ConnectionRepository,
  type DocumentStore,
  type InstitutionRepository,
  type InvoiceRepository,
  type PixContactRepository,
  type RecurrenceRepository,
  type TransactionRepository,
  type TransferRepository,
} from '@/ports/records'
import {
  type AccountRepository,
  type AuditLog,
  type BillRepository,
  type FinancialEntityRepository,
  type FundingRepository,
  type IdempotencyStore,
  type PayeeDirectory,
  type PaymentRepository,
  type PaymentSettingsProvider,
  type SecretStore,
} from '@/ports/repositories'
import {
  type ArchiveWriter,
  type CertificateInspector,
  type DocumentTextReader,
  type MailboxAuthorizer,
  type PdfWriter,
} from '@/ports/services'
import { type Clock, type IdGenerator } from '@/ports/system'
import {
  type WebhookEventStore,
  type WebhookProvider,
  type WebhookReader,
} from '@/ports/webhooks'
import { type RailRegistry } from '@/use-cases/build-payment-plan'

// Everything a use case may need; each factory picks its own slice.
export type Deps = {
  entities: FinancialEntityRepository
  accounts: AccountRepository
  institutions: InstitutionRepository
  transactions: TransactionRepository
  cardBills: CardBillRepository
  investments: InvestmentRepository
  indexRates: IndexRateRepository
  marketData: MarketData
  vehiclePrices: VehiclePrices
  recurrences: RecurrenceRepository
  connections: ConnectionRepository
  transfers: TransferRepository
  invoices: InvoiceRepository
  budgets: BudgetRepository
  goals: GoalRepository
  categories: CategoryRepository
  chat: ChatRepository
  pixContacts: PixContactRepository
  attachments: AttachmentRepository
  documents: DocumentStore
  bills: BillRepository
  payments: PaymentRepository
  fundings: FundingRepository
  funder: ReserveFunder
  payees: PayeeDirectory
  settings: PaymentSettingsProvider
  audit: AuditLog
  idempotency: IdempotencyStore
  secrets: SecretStore
  vault: SecretVault
  rails: RailRegistry
  railStatus: ReadonlyMap<RailId, RailStatusReader>
  openFinance: OpenFinanceProvider
  preview: PreviewProvider
  issuer: InvoiceIssuer
  // By id, so an invoice keeps reaching the issuer that issued it.
  issuers?: ReadonlyMap<string, InvoiceIssuer>
  nfseDistribution: NfseDistribution
  billSources: ReadonlyMap<string, BillSource>
  pixLocations: PixLocationResolver
  recipientDirectory: RecipientDirectory
  documentText: DocumentTextReader
  webhooks: ReadonlyMap<WebhookProvider, WebhookReader>
  webhookEvents: WebhookEventStore
  mailboxAuthorizer: MailboxAuthorizer
  certificates: CertificateInspector
  archives: ArchiveWriter
  pdfs: PdfWriter
  llm: LlmProvider
  alertStore: AlertRepository
  devices: DeviceTokenRepository
  notifier: Notifier
  alerts: AlertEmitter
  clock: Clock
  ids: IdGenerator
}
