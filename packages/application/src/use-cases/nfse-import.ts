import { Money, type FinancialEntity } from '@cashdeck/domain'
import { type DistributedNfse, type NfseLot } from '@/ports/providers'
import { type Invoice, type InvoiceClient } from '@/ports/records'
import { type Deps } from '@/use-cases/deps'
import { requireEntity } from '@/use-cases/shared'

type ImportDeps = Pick<
  Deps,
  | 'entities'
  | 'invoices'
  | 'documents'
  | 'nfseDistribution'
  | 'audit'
  | 'ids'
  | 'clock'
>

export type NfseImportResult = {
  imported: number
  cancelled: number
  skipped: number
  lastNsu: number
}

type Cursor = { nsu: number }

const CURSOR = 'nfse-distribution'
// Bounds one cron run; the next run carries on from the stored NSU.
const MAX_LOTS = 5
const UNIDENTIFIED_TAKER = 'Tomador não identificado'
const ISSUER = 'sefin'

const numberOf = (number: string) => number.replace(/^0+(?=\d)/, '')

export function makeNfseImport(deps: ImportDeps) {
  async function findClient(
    company: FinancialEntity,
    taker: DistributedNfse['taker'],
    name: string,
  ): Promise<InvoiceClient | null> {
    const byTaxId = taker.taxId
      ? await deps.invoices.findClientByTaxId(
          company.tenantId,
          company.id,
          taker.taxId,
        )
      : null
    return (
      byTaxId ??
      deps.invoices.findClientByName(company.tenantId, company.id, name)
    )
  }

  async function withAddress(
    client: InvoiceClient,
    address: InvoiceClient['address'],
  ): Promise<InvoiceClient> {
    if (client.address || !address) return client
    const located = { ...client, address }
    await deps.invoices.saveClient(located)
    return located
  }

  async function clientFor(
    company: FinancialEntity,
    taker: DistributedNfse['taker'],
  ): Promise<InvoiceClient> {
    const name = taker.name || UNIDENTIFIED_TAKER
    const existing = await findClient(company, taker, name)
    if (existing) return withAddress(existing, taker.address)
    const client: InvoiceClient = {
      id: deps.ids.next(),
      tenantId: company.tenantId,
      entityId: company.id,
      name,
      taxId: taker.taxId,
      country: taker.country,
      address: taker.address,
    }
    await deps.invoices.saveClient(client)
    return client
  }

  async function isKnown(company: FinancialEntity, note: DistributedNfse) {
    const { tenantId } = company
    if (await deps.invoices.findByExternalId(tenantId, note.accessKey)) {
      return true
    }
    if (
      note.dpsId &&
      (await deps.invoices.findByExternalId(tenantId, note.dpsId))
    ) {
      return true
    }
    // Notaas keeps its own id as externalId, so its notes are known by number;
    // one it still processes has none yet, and the lot waits for the poll.
    const sameMonth = await deps.invoices.all(tenantId, {
      entityId: company.id,
      competenceFrom: note.competence,
      competenceTo: note.competence,
    })
    const number = numberOf(note.number)
    if (
      sameMonth.some(
        invoice =>
          invoice.number !== null && numberOf(invoice.number) === number,
      )
    ) {
      return true
    }
    const pending = sameMonth.find(
      invoice =>
        invoice.number === null &&
        invoice.status === 'PROCESSING' &&
        invoice.issuer !== ISSUER,
    )
    if (pending) {
      throw new Error(
        `The NFS-e ${note.number} may be invoice ${pending.id}, still processing at ${pending.issuer}; the import waits for its number.`,
      )
    }
    return false
  }

  async function record(invoice: Invoice, action: string, details: object) {
    await deps.audit.record({
      id: deps.ids.next(),
      tenantId: invoice.tenantId,
      actor: 'SYSTEM',
      action,
      subjectId: invoice.id,
      rail: null,
      result: invoice.status,
      details: { ...details },
      at: deps.clock.now(),
    })
  }

  async function storeNote(
    company: FinancialEntity,
    note: DistributedNfse,
    result: NfseImportResult,
  ): Promise<void> {
    if (!note.accessKey) {
      throw new Error(`The NFS-e ${note.number} has no access key.`)
    }
    if (await isKnown(company, note)) {
      result.skipped += 1
      return
    }
    const client = await clientFor(company, note.taker)
    const invoice: Invoice = {
      id: deps.ids.next(),
      tenantId: company.tenantId,
      entityId: company.id,
      clientId: client.id,
      templateId: null,
      issuer: ISSUER,
      externalId: note.accessKey,
      number: note.number,
      status: 'ISSUED',
      amount: note.foreign
        ? Money.of(note.foreign.cents, note.foreign.currency)
        : Money.of(note.brlCents, 'BRL'),
      fxRate: null,
      brlAmountCents: note.brlCents,
      isExport: note.isExport,
      competence: note.competence,
      issueOn: note.issuedOn,
      description: note.description,
      serviceCode: note.serviceCode,
      pdfUrl: null,
      xmlUrl: null,
      cancelReason: null,
      dps: null,
      createdAt: deps.clock.now(),
    }
    await deps.invoices.save(invoice)
    await record(invoice, 'invoice.import', {
      accessKey: note.accessKey,
      number: note.number,
      competence: note.competence,
    })
    result.imported += 1
  }

  async function cancel(
    tenantId: string,
    key: string,
    result: NfseImportResult,
  ): Promise<void> {
    const invoice = await deps.invoices.findByExternalId(tenantId, key)
    if (!invoice || invoice.status === 'CANCELLED') return
    const cancelled: Invoice = { ...invoice, status: 'CANCELLED' }
    await deps.invoices.save(cancelled)
    await record(cancelled, 'invoice.import.cancel', { accessKey: key })
    result.cancelled += 1
  }

  async function storeLot(
    company: FinancialEntity,
    lot: NfseLot,
    result: NfseImportResult,
  ): Promise<void> {
    for (const note of lot.notes) {
      await storeNote(company, note, result)
    }
    for (const key of lot.cancelledKeys) {
      await cancel(company.tenantId, key, result)
    }
    await deps.documents.put<Cursor>(company.tenantId, CURSOR, company.id, {
      nsu: lot.lastNsu,
    })
    result.lastNsu = lot.lastNsu
  }

  // True when the lot moved the cursor, so another lot may follow.
  async function importAfter(
    company: FinancialEntity,
    result: NfseImportResult,
  ): Promise<boolean> {
    const nsu = result.lastNsu
    try {
      const lot = await deps.nfseDistribution.after(
        nsu,
        { tenantId: company.tenantId, entityId: company.id },
        company.taxId.value,
      )
      if (lot.lastNsu <= nsu) return false
      await storeLot(company, lot, result)
      return true
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`NFS-e import stopped after NSU ${nsu}: ${reason}`, {
        cause: error,
      })
    }
  }

  async function run(tenantId: string): Promise<NfseImportResult> {
    const company = await requireEntity(deps.entities, tenantId, 'PJ')
    const cursor = await deps.documents.get<Cursor>(
      tenantId,
      CURSOR,
      company.id,
    )
    const result: NfseImportResult = {
      imported: 0,
      cancelled: 0,
      skipped: 0,
      lastNsu: cursor?.nsu ?? 0,
    }
    for (let lots = 0; lots < MAX_LOTS; lots += 1) {
      if (!(await importAfter(company, result))) break
    }
    return result
  }

  return { run }
}
