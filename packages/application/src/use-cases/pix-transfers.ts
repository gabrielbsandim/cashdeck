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
  type LadderRun,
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
type Turn = { at: string }

const SCOPE = 'pix.transfer'
// Longer than the 5 minutes a request may run on the host.
export const TURN_MS = 6 * 60_000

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
    key: string,
    input: SendPixInput,
  ): Promise<string> {
    const { contact } = await contacts.resolve(tenantId, recipientFrom(input))
    const claim: SendClaim = {
      billId: deps.ids.next(),
      content: JSON.stringify([
        input.entity,
        input.amountCents,
        contact.pixKey,
      ]),
    }
    if (await deps.idempotency.claim(tenantId, key, SCOPE, claim)) {
      return claim.billId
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

  // One request at a time sends a confirmation. The next turn opens when this
  // one ends, or when it is older than any request can run.
  async function takeTurn(tenantId: string, key: string): Promise<string> {
    const now = deps.clock.now()
    for (let number = 1; ; number += 1) {
      const turn = `${key}:${number}`
      const mine: Turn = { at: now.toISOString() }
      if (await deps.idempotency.claim(tenantId, turn, SCOPE, mine)) {
        return turn
      }
      const held = required(
        await deps.idempotency.find<Turn>(tenantId, turn),
        'Pix',
      )
      const ended = await deps.idempotency.find(tenantId, `${turn}:ended`)
      if (!ended && now.getTime() - Date.parse(held.at) < TURN_MS) {
        throw new ConflictError(
          'This Pix is still being sent. Check your bills before trying again.',
        )
      }
    }
  }

  // Null while the bill still has to be paid.
  async function answered(
    tenantId: string,
    billId: string,
  ): Promise<SentPix | null> {
    const bill = await deps.bills.findById(tenantId, billId)
    if (!bill || bill.status === 'OPEN') {
      return null
    }
    return {
      billId,
      instructions:
        bill.status === 'ASSISTED' ? assistedInstructions(bill) : null,
    }
  }

  async function sendReserved(
    tenantId: string,
    input: SendPixInput,
    actor: Actor,
    billId: string,
  ): Promise<LadderRun> {
    // Saving it again would undo what the first try already recorded.
    if (await deps.bills.findById(tenantId, billId)) {
      return runLadder(tenantId, billId, { confirmed: true, actor })
    }
    const sent = await send(tenantId, input, actor, 'MANUAL', undefined, billId)
    return sent.run
  }

  // A confirmation repeated after its answer was lost gets the first bill back.
  async function sendOnce(
    tenantId: string,
    input: SendPixInput,
    actor: Actor,
  ): Promise<SentPix> {
    if (!input.clientId) {
      const { run } = await send(tenantId, input, actor)
      return { billId: run.bill.id, instructions: run.instructions }
    }
    const key = `pix-transfer:${input.clientId}`
    const billId = await reserveBill(tenantId, key, input)
    const before = await answered(tenantId, billId)
    if (before) {
      return before
    }
    const turn = await takeTurn(tenantId, key)
    try {
      const meanwhile = await answered(tenantId, billId)
      if (meanwhile) {
        return meanwhile
      }
      const run = await sendReserved(tenantId, input, actor, billId)
      return { billId, instructions: run.instructions }
    } finally {
      await deps.idempotency.claim(tenantId, `${turn}:ended`, SCOPE, {})
    }
  }

  return { preview, send, sendOnce }
}
