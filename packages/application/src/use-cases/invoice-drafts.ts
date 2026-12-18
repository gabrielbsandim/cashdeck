import { Money, ValidationError } from '@cashdeck/domain'
import { type z } from 'zod'
import {
  type createInvoiceDraftSchema,
  type InvoiceDetailView,
  type updateInvoiceDraftSchema,
} from '@/dtos/invoices'
import { type Invoice } from '@/ports/records'
import { type Deps } from '@/use-cases/deps'
import { findUnbilledReceipt, toInvoiceView } from '@/use-cases/invoices'
import {
  clientFrom,
  isExportFor,
  saveClientFor,
} from '@/use-cases/invoice-templates'
import { required, requireEntity } from '@/use-cases/shared'

type DraftDeps = Pick<
  Deps,
  | 'entities'
  | 'accounts'
  | 'transactions'
  | 'invoices'
  | 'audit'
  | 'clock'
  | 'ids'
  | 'issuer'
>

type DraftPatch = z.infer<typeof updateInvoiceDraftSchema>
type DraftInput = z.infer<typeof createInvoiceDraftSchema>

function refuseBrlTotalOnBrl(amount: Money, typed?: number) {
  if (amount.currency === 'BRL' && typed !== undefined) {
    throw new ValidationError(
      'Only a foreign currency invoice takes a BRL total.',
    )
  }
}

// A typed BRL total belongs to one foreign amount, so a new amount needs it again.
function brlTotalOf(invoice: Invoice, amount: Money, typed?: number) {
  refuseBrlTotalOnBrl(amount, typed)
  if (amount.currency === 'BRL') {
    return null
  }
  if (typed !== undefined) {
    return typed
  }
  return amount.equals(invoice.amount) ? invoice.brlAmountCents : null
}

export function makeInvoiceDrafts(deps: DraftDeps) {
  async function find(tenantId: string, id: string) {
    const entity = await requireEntity(deps.entities, tenantId, 'PJ')
    const invoice = await deps.invoices.findById(tenantId, id)
    const owned = invoice?.entityId === entity.id ? invoice : null
    return { entity, invoice: required(owned, 'Invoice') }
  }

  async function view(invoice: Invoice): Promise<InvoiceDetailView> {
    const client = await deps.invoices.findClient(
      invoice.tenantId,
      invoice.clientId,
    )
    return {
      ...toInvoiceView(invoice, client),
      clientTaxId: client?.taxId ?? null,
      clientCountry: client?.country ?? 'BR',
      clientAddress: client?.address ?? null,
      description: invoice.description,
      serviceCode: invoice.serviceCode,
      brlAmountCents: invoice.brlAmountCents,
    }
  }

  async function get(tenantId: string, id: string) {
    return view((await find(tenantId, id)).invoice)
  }

  // Export and the exchange rate follow the client and the currency the same
  // way a drafted template sets them, so issuing reads them as if new.
  async function update(
    tenantId: string,
    id: string,
    patch: DraftPatch,
  ): Promise<InvoiceDetailView> {
    const { entity, invoice } = await find(tenantId, id)
    if (invoice.status !== 'DRAFT') {
      throw new ValidationError('Only a draft invoice can be edited.')
    }
    if (invoice.dps) {
      throw new ValidationError(
        'This draft already has a DPS number and can no longer be edited.',
      )
    }
    const client = patch.client
      ? await saveClientFor(deps, entity, patch.client)
      : await deps.invoices.findClient(tenantId, invoice.clientId)
    const amount = Money.of(
      patch.amountCents ?? invoice.amount.cents,
      patch.currency ?? invoice.amount.currency,
    )
    const sameCurrency = amount.currency === invoice.amount.currency
    const updated: Invoice = {
      ...invoice,
      clientId: client?.id ?? invoice.clientId,
      description: patch.description ?? invoice.description,
      serviceCode: patch.serviceCode ?? invoice.serviceCode,
      amount,
      fxRate: sameCurrency ? invoice.fxRate : null,
      brlAmountCents: brlTotalOf(invoice, amount, patch.brlAmountCents),
      isExport: isExportFor(client),
      issueOn: patch.issueOn ?? invoice.issueOn,
      competence: patch.competence ?? invoice.competence,
    }
    // Conditional write: an approve may have numbered or issued it since the read.
    if (!(await deps.invoices.saveDraft(updated))) {
      throw new ValidationError(
        'This draft was numbered or issued meanwhile and can no longer be edited.',
      )
    }
    await deps.audit.record({
      id: deps.ids.next(),
      tenantId,
      actor: 'USER',
      action: 'invoice.update',
      subjectId: invoice.id,
      rail: null,
      result: 'UPDATED',
      details: { fields: Object.keys(patch) },
      at: deps.clock.now(),
    })
    return view(updated)
  }

  async function create(
    tenantId: string,
    input: DraftInput,
  ): Promise<InvoiceDetailView> {
    const entity = await requireEntity(deps.entities, tenantId, 'PJ')
    const amount = Money.of(input.amountCents, input.currency)
    refuseBrlTotalOnBrl(amount, input.brlAmountCents)
    const receipt = input.receiptId
      ? await findUnbilledReceipt(deps, entity, input.receiptId)
      : null
    const client = await clientFrom(deps, entity, input.client)
    if (isExportFor(client) && amount.currency === 'BRL') {
      throw new ValidationError('An export needs its foreign currency.')
    }
    await deps.invoices.saveClient(client)
    const now = deps.clock.now()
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
      amount,
      fxRate: null,
      brlAmountCents: input.brlAmountCents ?? null,
      isExport: isExportFor(client),
      competence: input.competence,
      issueOn: input.issueOn,
      description: input.description,
      serviceCode: input.serviceCode,
      pdfUrl: null,
      xmlUrl: null,
      createdAt: now,
    }
    await deps.invoices.save(draft)
    if (receipt) {
      await deps.transactions.save({ ...receipt, invoiceId: draft.id })
    }
    await deps.audit.record({
      id: deps.ids.next(),
      tenantId,
      actor: 'USER',
      action: 'invoice.create',
      subjectId: draft.id,
      rail: null,
      result: 'DRAFT',
      details: { clientId: client.id, receiptId: receipt?.id ?? null },
      at: now,
    })
    return view(draft)
  }

  return { get, create, update }
}
