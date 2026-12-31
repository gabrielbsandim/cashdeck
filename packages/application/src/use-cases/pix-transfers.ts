import {
  type BillSource,
  createBill,
  type LocalDate,
  Money,
  type PixContact,
} from '@cashdeck/domain'
import {
  type PixPreviewView,
  type PreviewPixInput,
  type SendPixInput,
} from '@/dtos/pix-contacts'
import { ConflictError } from '@/errors/errors'
import {
  type ChatActionDetails,
  type ChatRecipient,
  EMPTY_DETAILS,
} from '@/ports/chat'
import { type AssistedInstructions } from '@/ports/payment-rail'
import { type VerifiedPayee } from '@/ports/providers'
import { type Actor } from '@/ports/repositories'
import { sanitize } from '@/use-cases/chat/hardening'
import { type Deps } from '@/use-cases/deps'
import { withLadderAlerts } from '@/use-cases/ladder-alerts'
import { makePixContacts, recipientFrom } from '@/use-cases/pix-contacts'
import {
  assistedInstructions,
  makeRunPaymentLadder,
} from '@/use-cases/run-payment-ladder'
import { requireEntity, required, today } from '@/use-cases/shared'

// A failed lookup never blocks the payment; it only leaves it unverified.
export async function checkedRecipient(
  lookup: () => Promise<VerifiedPayee | null>,
  fallback: string,
): Promise<ChatRecipient> {
  const payee = await lookup().catch(() => null)
  if (!payee) {
    return { name: fallback, taxId: null, bank: null, verified: false }
  }
  return {
    name: sanitize(payee.name, 120),
    taxId: payee.taxId && sanitize(payee.taxId, 20),
    bank: payee.bank && sanitize(payee.bank, 120),
    verified: true,
  }
}

// What the card shows of a Pix waiting for the user, whoever proposed it.
export function pixDetails(input: {
  contact: PixContact
  isNew: boolean
  amount: Money
  day: LocalDate
  recipient: ChatRecipient
}): ChatActionDetails {
  const { contact } = input
  return {
    ...EMPTY_DETAILS,
    payee: sanitize(contact.name, 80),
    amount: input.amount.toJSON(),
    dueDate: input.day,
    pixKey: contact.pixKey,
    pixKeyType: contact.pixKeyType,
    contactHandle: contact.handle,
    newContact: input.isNew,
    recipient: input.recipient,
  }
}

type SendClaim = { billId: string; content: string }

export type SentPix = {
  billId: string
  instructions: AssistedInstructions | null
}

export function makePixTransfers(deps: Deps) {
  const contacts = makePixContacts(deps)
  const runLadder = withLadderAlerts(makeRunPaymentLadder(deps), deps.alerts)

  async function preview(
    tenantId: string,
    input: PreviewPixInput,
  ): Promise<PixPreviewView> {
    const owner = await requireEntity(deps.entities, tenantId, input.entity)
    const { contact, isNew } = await contacts.resolve(
      tenantId,
      recipientFrom(input),
    )
    const key = { type: contact.pixKeyType, value: contact.pixKey }
    const recipient = await checkedRecipient(
      () =>
        deps.recipientDirectory.ownerOfKey(key, {
          tenantId,
          entityId: owner.id,
        }),
      contact.name,
    )
    return {
      contact: {
        id: isNew ? null : contact.id,
        name: contact.name,
        handle: contact.handle,
        pixKey: contact.pixKey,
        pixKeyType: contact.pixKeyType,
        isNew,
      },
      recipient,
    }
  }

  // The Pay tab and a Pix the chat proposed both land here once confirmed.
  async function send(
    tenantId: string,
    input: SendPixInput,
    actor: Actor,
    source: BillSource = 'MANUAL',
    approvedKey?: string | null,
    billId?: string,
  ) {
    const owner = await requireEntity(deps.entities, tenantId, input.entity)
    const contact = await contacts.recordPaid(
      tenantId,
      recipientFrom(input),
      approvedKey,
    )
    const now = deps.clock.now()
    const bill = createBill({
      id: billId ?? deps.ids.next(),
      tenantId,
      entityId: owner.id,
      kind: 'PIX_KEY',
      source,
      payee: contact.name,
      amount: Money.of(input.amountCents),
      dueDate: today(now),
      code: contact.pixKey,
      createdAt: now,
    })
    await deps.bills.save(bill)
    const run = await runLadder(tenantId, bill.id, { confirmed: true, actor })
    return { run, contactId: contact.id }
  }

  // The id of the bill a confirmation pays, the same one every time it comes.
  async function reserveBill(
    tenantId: string,
    input: SendPixInput,
  ): Promise<string> {
    const billId = deps.ids.next()
    if (!input.clientId) {
      return billId
    }
    const key = `pix-transfer:${input.clientId}`
    const claim: SendClaim = { billId, content: JSON.stringify(input) }
    if (await deps.idempotency.claim(tenantId, key, 'pix.transfer', claim)) {
      return billId
    }
    const first = required(
      await deps.idempotency.find<SendClaim>(tenantId, key),
      'Pix',
    )
    if (first.content !== claim.content) {
      throw new ConflictError('This clientId already sent another Pix.')
    }
    return first.billId
  }

  // A confirmation repeated after its answer was lost gets the first bill back.
  async function sendOnce(
    tenantId: string,
    input: SendPixInput,
    actor: Actor,
  ): Promise<SentPix> {
    const billId = await reserveBill(tenantId, input)
    const sent = await deps.bills.findById(tenantId, billId)
    if (sent) {
      return {
        billId,
        instructions:
          sent.status === 'ASSISTED' ? assistedInstructions(sent) : null,
      }
    }
    const { run } = await send(
      tenantId,
      input,
      actor,
      'MANUAL',
      undefined,
      billId,
    )
    return { billId, instructions: run.instructions }
  }

  return { preview, send, sendOnce }
}
