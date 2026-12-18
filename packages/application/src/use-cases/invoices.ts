import {
  daysBetween,
  type FinancialEntity,
  type LocalDate,
  type Transaction,
  ValidationError,
} from '@cashdeck/domain'
import { type z } from 'zod'
import { money } from '@/dtos/common'
import {
  type InvoiceClientProfileView,
  type InvoiceView,
  type issuerCertificateSchema,
  type IssuerSetupView,
  type listInvoicesQuerySchema,
  type saveIssuerSchema,
} from '@/dtos/invoices'
import { ConflictError, ProviderError } from '@/errors/errors'
import { type InvoiceDraft, type IssuerFiscalProfile } from '@/ports/providers'
import {
  type Invoice,
  type InvoiceClient,
  type InvoiceStatus,
} from '@/ports/records'
import { type Page } from '@/ports/repositories'
import { emitAlert, invoiceAlert } from '@/use-cases/alert-events'
import { credentialName, putCredential } from '@/use-cases/credentials'
import { type Deps } from '@/use-cases/deps'
import {
  makeInvoiceLifecycle,
  rejectionOf,
} from '@/use-cases/invoice-lifecycle'
import { isExportFor } from '@/use-cases/invoice-templates'
import {
  type IssQuote,
  issQuote,
  simplesRatePercent,
} from '@/use-cases/revenue'
import {
  brlOf,
  decodeUpload,
  monthOf,
  required,
  requireEntity,
  requireEntityById,
  today,
} from '@/use-cases/shared'

// LC 116/2003, item 1: the IT services a small company usually invoices.
export const SERVICE_CODES = [
  { code: '01.01', description: 'Análise e desenvolvimento de sistemas' },
  { code: '01.02', description: 'Programação' },
  {
    code: '01.03',
    description: 'Processamento, armazenamento ou hospedagem de dados',
  },
  { code: '01.04', description: 'Elaboração de programas de computadores' },
  {
    code: '01.05',
    description: 'Licenciamento ou cessão de direito de uso de programas',
  },
  { code: '01.06', description: 'Assessoria e consultoria em informática' },
  { code: '01.07', description: 'Suporte técnico em informática' },
  {
    code: '01.08',
    description: 'Planejamento, confecção e manutenção de páginas eletrônicas',
  },
] as const

export type IssuerSetup = {
  kind: IssuerSetupView['kind']
  city: string
  municipalRegistration: string
  serviceCode: string
  // Absent on a setup saved before the national issuer needed them.
  cityCode?: string | null
  cTribNac?: string | null
  nbs?: string | null
  certificateName: string | null
  certificateExpiresOn: LocalDate | null
  certificateFingerprint: string | null
}

export const ISSUER_COLLECTION = 'issuer'
// The national web issuer numbers its DPS on series 70000, so ours cannot collide.
export const DPS_SERIES = '1'

const EXPIRING_SOON_DAYS = 45

export function certificateStateOf(
  expiresOn: LocalDate | null,
  day: LocalDate,
): IssuerSetupView['certificateState'] {
  if (expiresOn === null) {
    return null
  }
  const days = daysBetween(day, expiresOn)
  if (days < 0) {
    return 'EXPIRED'
  }
  return days <= EXPIRING_SOON_DAYS ? 'EXPIRING_SOON' : 'VALID'
}

export function serviceCodeOf(code: string) {
  const known = SERVICE_CODES.find(candidate => candidate.code === code)
  return known ?? { code, description: code }
}

export function issuerCertificateSecret(entityId: string): string {
  return credentialName('NFSE_CERTIFICATE', entityId)
}

function toSetupView(setup: IssuerSetup, day: LocalDate): IssuerSetupView {
  return {
    kind: setup.kind,
    city: setup.city,
    certificateName: setup.certificateName,
    certificateExpiresOn: setup.certificateExpiresOn,
    certificateState: certificateStateOf(setup.certificateExpiresOn, day),
    municipalRegistration: setup.municipalRegistration,
    serviceCode: serviceCodeOf(setup.serviceCode),
    cityCode: setup.cityCode ?? null,
    cTribNac: setup.cTribNac ?? null,
    nbs: setup.nbs ?? null,
  }
}

async function company(deps: Pick<Deps, 'entities'>, tenantId: string) {
  return requireEntity(deps.entities, tenantId, 'PJ')
}

export function makeIssuerSetup(
  deps: Pick<Deps, 'entities' | 'documents' | 'clock'>,
) {
  return {
    async get(tenantId: string): Promise<IssuerSetupView | null> {
      const entity = await company(deps, tenantId)
      const setup = await deps.documents.get<IssuerSetup>(
        tenantId,
        ISSUER_COLLECTION,
        entity.id,
      )
      return setup && toSetupView(setup, today(deps.clock.now()))
    },

    async save(
      tenantId: string,
      input: z.infer<typeof saveIssuerSchema>,
    ): Promise<IssuerSetupView> {
      const entity = await company(deps, tenantId)
      const current = await deps.documents.get<IssuerSetup>(
        tenantId,
        ISSUER_COLLECTION,
        entity.id,
      )
      const setup: IssuerSetup = {
        certificateName: null,
        certificateExpiresOn: null,
        certificateFingerprint: null,
        ...current,
        ...input,
      }
      await deps.documents.put(tenantId, ISSUER_COLLECTION, entity.id, setup)
      return toSetupView(setup, today(deps.clock.now()))
    },
  }
}

export function makeUploadIssuerCertificate(
  deps: Pick<
    Deps,
    'entities' | 'documents' | 'secrets' | 'vault' | 'certificates' | 'clock'
  >,
) {
  return async function uploadIssuerCertificate(
    tenantId: string,
    input: z.infer<typeof issuerCertificateSchema>,
  ): Promise<IssuerSetupView> {
    const entity = await company(deps, tenantId)
    const setup = required(
      await deps.documents.get<IssuerSetup>(
        tenantId,
        ISSUER_COLLECTION,
        entity.id,
      ),
      'Issuer setup',
    )
    const bytes = decodeUpload(input.base64)
    const facts = deps.certificates.inspect({ fileName: input.fileName, bytes })
    await putCredential(
      deps,
      tenantId,
      issuerCertificateSecret(entity.id),
      JSON.stringify({
        fileName: input.fileName,
        base64: input.base64,
        password: input.password,
      }),
    )
    const updated: IssuerSetup = {
      ...setup,
      certificateName: input.fileName,
      certificateExpiresOn: facts.validUntil ?? input.expiresOn,
      certificateFingerprint: facts.fingerprint,
    }
    await deps.documents.put(tenantId, ISSUER_COLLECTION, entity.id, updated)
    return toSetupView(updated, today(deps.clock.now()))
  }
}

export function makeTestIssuer(
  deps: Pick<Deps, 'issuer' | 'clock' | 'entities'>,
) {
  return async function testIssuer(tenantId: string) {
    const entity = await company(deps, tenantId)
    const started = deps.clock.now().getTime()
    const check = await deps.issuer.check({ tenantId, entityId: entity.id })
    if (!check.ok) {
      throw new ProviderError(deps.issuer.id, check.message ?? 'check failed')
    }
    return {
      protocol: check.message ?? 'OK',
      elapsedMs: deps.clock.now().getTime() - started,
    }
  }
}

export function toInvoiceView(
  invoice: Invoice,
  client: InvoiceClient | null,
): InvoiceView {
  return {
    id: invoice.id,
    client: client?.name ?? '',
    amount: money(invoice.amount),
    status: invoice.status,
    number: invoice.number,
    competence: invoice.competence,
    issueOn: invoice.issueOn,
    recurring: invoice.templateId !== null,
    isExport: invoice.isExport,
    pdfUrl: invoice.pdfUrl,
  }
}

export function makeInvoiceViews(deps: Pick<Deps, 'invoices'>) {
  return async function invoiceViews(
    tenantId: string,
    invoices: readonly Invoice[],
  ): Promise<InvoiceView[]> {
    const views: InvoiceView[] = []
    for (const invoice of invoices) {
      const client = await deps.invoices.findClient(tenantId, invoice.clientId)
      views.push(toInvoiceView(invoice, client))
    }
    return views
  }
}

export function makeListInvoices(deps: Pick<Deps, 'entities' | 'invoices'>) {
  const views = makeInvoiceViews(deps)
  return async function listInvoices(
    tenantId: string,
    query: z.infer<typeof listInvoicesQuerySchema>,
  ): Promise<Page<InvoiceView>> {
    const entity = await company(deps, tenantId)
    const page = await deps.invoices.list(
      tenantId,
      {
        entityId: entity.id,
        status: query.status,
        competenceFrom: query.month,
        competenceTo: query.month,
      },
      { cursor: query.cursor, limit: query.limit },
    )
    return {
      items: await views(tenantId, page.items),
      nextCursor: page.nextCursor,
    }
  }
}

// A cancelled or rejected note may carry the data that was wrong, so it never prefills.
const PROFILE_SKIPPED: ReadonlySet<InvoiceStatus> = new Set([
  'CANCELLED',
  'REJECTED',
])

function newerThan(a: Invoice, b: Invoice): boolean {
  if (a.issueOn !== b.issueOn) return a.issueOn > b.issueOn
  return a.createdAt > b.createdAt
}

function latestPerClient(invoices: readonly Invoice[]): Invoice[] {
  const latest = new Map<string, Invoice>()
  for (const invoice of invoices) {
    if (PROFILE_SKIPPED.has(invoice.status)) continue
    const kept = latest.get(invoice.clientId)
    if (kept && !newerThan(invoice, kept)) continue
    latest.set(invoice.clientId, invoice)
  }
  return [...latest.values()]
}

function profileOf(
  invoice: Invoice,
  client: InvoiceClient,
): InvoiceClientProfileView {
  return {
    client: {
      name: client.name,
      taxId: client.taxId,
      country: client.country,
      address: client.address,
    },
    description: invoice.description,
    serviceCode: invoice.serviceCode,
    currency: invoice.amount.currency,
    amountCents: invoice.amount.cents,
    lastIssueOn: invoice.issueOn,
  }
}

export function makeListInvoiceClients(
  deps: Pick<Deps, 'entities' | 'invoices'>,
) {
  return async function listInvoiceClients(
    tenantId: string,
  ): Promise<InvoiceClientProfileView[]> {
    const entity = await company(deps, tenantId)
    const invoices = await deps.invoices.all(tenantId, { entityId: entity.id })
    const profiles: InvoiceClientProfileView[] = []
    for (const invoice of latestPerClient(invoices)) {
      const client = await deps.invoices.findClient(tenantId, invoice.clientId)
      if (!client) continue
      profiles.push(profileOf(invoice, client))
    }
    return profiles.sort(
      (a, b) =>
        b.lastIssueOn.localeCompare(a.lastIssueOn) ||
        a.client.name.localeCompare(b.client.name),
    )
  }
}

async function draftToIssue(
  deps: Pick<Deps, 'invoices'>,
  tenantId: string,
  invoiceId: string,
): Promise<Invoice> {
  const invoice = required(
    await deps.invoices.findById(tenantId, invoiceId),
    'Invoice',
  )
  if (invoice.status !== 'DRAFT') {
    throw new ValidationError('Only a draft invoice can be issued.')
  }
  if (invoice.amount.currency !== 'BRL' && invoice.brlAmountCents === null) {
    throw new ValidationError(
      'A foreign currency invoice needs its BRL total before issuing.',
    )
  }
  return invoice
}

// A foreign client with no tax id goes out as cNaoNIF, which needs its address.
function requireForeignAddress(invoice: Invoice, client: InvoiceClient) {
  if (!invoice.isExport) return
  if (client.taxId?.trim() || client.address) return
  throw new ValidationError(
    'An export to a client without a tax id needs the client address.',
  )
}

async function clientOf(
  deps: Pick<Deps, 'invoices'>,
  invoice: Invoice,
): Promise<InvoiceClient> {
  return required(
    await deps.invoices.findClient(invoice.tenantId, invoice.clientId),
    'Invoice client',
  )
}

async function reserveDps(
  deps: Pick<Deps, 'invoices'>,
  tenantId: string,
  checked: Invoice,
) {
  const dps = await deps.invoices.reserveDpsNumber(
    tenantId,
    checked.id,
    DPS_SERIES,
    {
      serviceCode: checked.serviceCode,
      competence: checked.competence,
      isExport: checked.isExport,
      currency: checked.amount.currency,
      brlAmountCents: checked.brlAmountCents,
    },
  )
  if (!dps) {
    throw new ConflictError(
      'The invoice changed while being issued. Review it and issue it again.',
    )
  }
  return dps
}

const FISCAL_FIELDS = [
  ['municipalRegistration', 'municipal registration'],
  ['cityCode', 'IBGE city code'],
  ['cTribNac', 'national service code (cTribNac)'],
] as const

// The LC 116 item and subitem (01.07, or 1.07) as the digits cTribNac opens with.
const lc116Digits = (serviceCode: string) =>
  serviceCode
    .split('.')
    .map(part => part.padStart(2, '0'))
    .join('')

async function fiscalProfileOf(
  deps: Pick<Deps, 'entities' | 'documents'>,
  tenantId: string,
  invoice: Invoice,
  quote: IssQuote,
): Promise<IssuerFiscalProfile> {
  const entity = await requireEntityById(
    deps.entities,
    tenantId,
    invoice.entityId,
  )
  const setup = await deps.documents.get<IssuerSetup>(
    tenantId,
    ISSUER_COLLECTION,
    entity.id,
  )
  if (setup === null) {
    throw new ValidationError('Save the issuer setup before issuing.')
  }
  const codes = {
    municipalRegistration: setup.municipalRegistration,
    cityCode: setup.cityCode ?? '',
    cTribNac: setup.cTribNac ?? '',
  }
  const missing = FISCAL_FIELDS.find(([field]) => codes[field] === '')
  if (missing) {
    throw new ValidationError(
      `The issuer setup needs the ${missing[1]} before issuing.`,
    )
  }
  const item = lc116Digits(invoice.serviceCode)
  if (item.length < 4 || !codes.cTribNac.startsWith(item)) {
    throw new ValidationError(
      `The invoice service code ${invoice.serviceCode} is not the item of the issuer national service code ${codes.cTribNac}.`,
    )
  }
  const taxRegime = required(entity.taxRegime, 'Tax regime')
  const rate = simplesRatePercent(quote, invoice.isExport)
  if (taxRegime === 'SIMPLES_NACIONAL' && rate === null) {
    throw new ValidationError(
      'Simples Nacional needs a declared annex or twelve months of payroll to state its rate.',
    )
  }
  return {
    cnpj: entity.taxId.value,
    ...codes,
    nbs: setup.nbs ?? null,
    taxRegime,
    simplesRatePercent: taxRegime === 'SIMPLES_NACIONAL' ? rate : null,
  }
}

const quoteFor = (
  deps: Pick<Deps, 'invoices' | 'documents'>,
  tenantId: string,
  invoice: Invoice,
) => issQuote(deps, tenantId, invoice.entityId, invoice.competence)

function issuerDraftOf(
  invoice: Invoice,
  client: InvoiceClient,
  quote: IssQuote,
  fiscal: IssuerFiscalProfile | null,
): InvoiceDraft {
  return {
    tenantId: invoice.tenantId,
    entityId: invoice.entityId,
    clientName: client.name,
    clientTaxId: client.taxId,
    serviceCode: invoice.serviceCode,
    description: invoice.description,
    amountCents: invoice.amount.cents,
    currency: invoice.amount.currency,
    brlAmountCents: brlOf(invoice).cents,
    export: invoice.isExport,
    issRatePercent: invoice.isExport ? null : quote.ratePercent,
    dps: invoice.dps ?? null,
    competence: invoice.competence,
    clientCountry: client.country,
    clientAddress: client.address,
    fiscal,
  }
}

export function makeIssueInvoice(
  deps: Pick<
    Deps,
    'entities' | 'invoices' | 'documents' | 'issuer' | 'audit' | 'clock' | 'ids'
  > &
    Partial<Pick<Deps, 'alerts'>>,
) {
  const lifecycle = makeInvoiceLifecycle(deps)
  return async function issueInvoice(
    tenantId: string,
    invoiceId: string,
  ): Promise<Invoice> {
    const loaded = await draftToIssue(deps, tenantId, invoiceId)
    const byDps = deps.issuer.numbering === 'DPS'
    // A DPS reserved under the Sefin may already be there; sending the draft
    // through an issuer that numbers by itself could issue it twice.
    if (!byDps && loaded.dps) {
      throw new ValidationError(
        'This draft already holds a DPS number; issue it with the national issuer.',
      )
    }
    if (byDps) {
      // Refuse before reserving: a draft holding a DPS number is locked. What
      // changes before the reservation is checked again below, after it.
      const client = await clientOf(deps, loaded)
      const quote = await quoteFor(deps, tenantId, loaded)
      const fiscal = await fiscalProfileOf(deps, tenantId, loaded, quote)
      requireForeignAddress(loaded, client)
      deps.issuer.validate?.(issuerDraftOf(loaded, client, quote, fiscal))
    }
    const dps = byDps ? await reserveDps(deps, tenantId, loaded) : null
    // Read again: an edit the reservation did not compare is what goes out.
    const invoice = dps ? await draftToIssue(deps, tenantId, invoiceId) : loaded
    const client = await clientOf(deps, invoice)
    const quote = await quoteFor(deps, tenantId, invoice)
    const fiscal = dps
      ? await fiscalProfileOf(deps, tenantId, invoice, quote)
      : null
    const issued = await deps.issuer.issue(
      issuerDraftOf({ ...invoice, dps }, client, quote, fiscal),
      `invoice:${invoice.id}`,
    )
    const updated: Invoice = {
      ...invoice,
      dps,
      issuer: deps.issuer.id,
      // An answer without an id stores none: '' would collide on the unique index.
      externalId: issued.externalId || null,
      number: issued.number,
      status: issued.status,
      pdfUrl: issued.pdfUrl,
      xmlUrl: issued.xmlUrl,
    }
    await deps.invoices.save(updated)
    await deps.audit.record({
      id: deps.ids.next(),
      tenantId,
      actor: 'USER',
      action: 'invoice.issue',
      subjectId: invoice.id,
      rail: null,
      result: issued.status,
      details: {
        externalId: issued.externalId,
        issuer: deps.issuer.id,
        ...rejectionOf(issued),
      },
      at: deps.clock.now(),
    })
    await lifecycle.storeFiles(updated)
    await emitAlert(deps.alerts, invoiceAlert(updated, client.name))
    return updated
  }
}

export async function findUnbilledReceipt(
  deps: Pick<Deps, 'accounts' | 'transactions'>,
  entity: FinancialEntity,
  transactionId: string,
): Promise<Transaction> {
  const receipt = required(
    await deps.transactions.findById(entity.tenantId, transactionId),
    'Transaction',
  )
  const account = await deps.accounts.findById(
    entity.tenantId,
    receipt.accountId,
  )
  if (account?.entityId !== entity.id || !receipt.amount.isPositive()) {
    throw new ValidationError('Only a company income can be invoiced.')
  }
  if (receipt.transferGroupId !== null) {
    throw new ValidationError('A transfer between accounts is not invoiced.')
  }
  if (receipt.invoiceId !== null) {
    throw new ValidationError('This income already has an invoice.')
  }
  return receipt
}

// The line of a statement may name no payer ("Pix received"), and an export
// needs its foreign amount: both take the invoice form instead.
async function domesticPayer(
  deps: Pick<Deps, 'invoices'>,
  entity: FinancialEntity,
  name: string,
): Promise<InvoiceClient> {
  const client = await deps.invoices.findClientByName(
    entity.tenantId,
    entity.id,
    name,
  )
  if (!client || isExportFor(client)) {
    throw new ValidationError(
      'Create the invoice from this income and choose its client before issuing.',
    )
  }
  return client
}

// An income with no invoice yet becomes a draft for the same payer, then is
// issued; the receipt points at it so it leaves the unbilled list.
export function makeInvoiceReceipt(
  deps: Pick<
    Deps,
    | 'entities'
    | 'accounts'
    | 'transactions'
    | 'invoices'
    | 'documents'
    | 'issuer'
    | 'audit'
    | 'clock'
    | 'ids'
  >,
) {
  const issue = makeIssueInvoice(deps)
  return async function invoiceReceipt(
    tenantId: string,
    transactionId: string,
  ): Promise<Invoice> {
    const entity = await company(deps, tenantId)
    const receipt = await findUnbilledReceipt(deps, entity, transactionId)
    const setup = required(
      await deps.documents.get<IssuerSetup>(
        tenantId,
        ISSUER_COLLECTION,
        entity.id,
      ),
      'Issuer setup',
    )
    const client = await domesticPayer(deps, entity, receipt.description)
    const day = today(deps.clock.now())
    const draft: Invoice = {
      id: deps.ids.next(),
      tenantId,
      entityId: entity.id,
      clientId: client.id,
      templateId: null,
      issuer: deps.issuer.id,
      externalId: null,
      number: null,
      status: 'DRAFT',
      amount: receipt.amount,
      fxRate: null,
      brlAmountCents: null,
      isExport: receipt.amount.currency !== 'BRL',
      competence: monthOf(receipt.bookedOn),
      issueOn: day,
      description: serviceCodeOf(setup.serviceCode).description,
      serviceCode: setup.serviceCode,
      pdfUrl: null,
      xmlUrl: null,
      createdAt: deps.clock.now(),
    }
    await deps.invoices.save(draft)
    // Linked first, so a failed issue is retried by approving this draft and its number.
    await deps.transactions.save({ ...receipt, invoiceId: draft.id })
    return issue(tenantId, draft.id)
  }
}
