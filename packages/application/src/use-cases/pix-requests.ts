import { Money, parseHandle, type PixContact } from '@cashdeck/domain'
import {
  type CreatePixRequestInput,
  type PixRequestView,
} from '@/dtos/pix-requests'
import { ConflictError, NotFoundError } from '@/errors/errors'
import { type ChatAction } from '@/ports/chat'
import { type Actor } from '@/ports/repositories'
import { emitAlert, formatMoney } from '@/use-cases/alert-events'
import { ACTION_TTL_MS, actionStatus } from '@/use-cases/chat/chat'
import { sanitize } from '@/use-cases/chat/hardening'
import { type Deps } from '@/use-cases/deps'
import { checkedRecipient, pixDetails } from '@/use-cases/pix-transfers'
import { required, requireEntity, today } from '@/use-cases/shared'

// The session that asks, named on the card by its device.
export type Requester = { id: string; deviceName: string }

const prefixOf = (sessionId: string) => `${sessionId}.`

function messageText(device: string, payee: string, note?: string): string {
  return [
    `${device} pediu um Pix para ${payee}.`,
    note ? `Motivo: ${sanitize(note, 140)}` : '',
    'Nada foi enviado ainda. Confira e confirme no cartão.',
  ]
    .filter(line => line !== '')
    .join('\n')
}

// Asks for a Pix the user approves in the app: it only leaves a pending chat
// action, so no bill exists, and nothing can pay, before that approval.
export function makePixRequests(deps: Deps) {
  async function contactOf(
    tenantId: string,
    input: CreatePixRequestInput,
  ): Promise<PixContact> {
    if (input.contactId) {
      return required(
        await deps.pixContacts.findById(tenantId, input.contactId),
        'Contact',
      )
    }
    const handle = parseHandle(input.handle as string)
    const all = await deps.pixContacts.list(tenantId)
    return required(
      all.find(contact => contact.handle === handle) ?? null,
      'Contact',
    )
  }

  async function view(action: ChatAction): Promise<PixRequestView> {
    const billId = action.result?.billId
    const bill = billId
      ? await deps.bills.findById(action.tenantId, billId)
      : null
    return {
      id: action.id,
      threadId: action.threadId,
      status: actionStatus(action, deps.clock.now()),
      billStatus: bill?.status ?? null,
      amountCents: Number(action.target.amountCents),
      contact: action.details.payee as string,
      recipient: action.details.recipient,
      error: action.error,
      expiresAt: new Date(
        action.createdAt.getTime() + ACTION_TTL_MS,
      ).toISOString(),
    }
  }

  function assertSame(
    stored: ChatAction,
    input: CreatePixRequestInput,
    contact: PixContact,
  ): ChatAction {
    const same =
      stored.target.contactId === contact.id &&
      stored.target.amountCents === String(input.amountCents) &&
      stored.entity === input.entity
    if (!same) {
      throw new ConflictError('This clientId already asked for another Pix.')
    }
    return stored
  }

  // The thread and the message share the action id, so a repeat after a crash
  // completes the same card instead of leaving a second one.
  async function propose(
    tenantId: string,
    id: string,
    input: CreatePixRequestInput,
    contact: PixContact,
    device: string,
  ): Promise<{ action: ChatAction; added: boolean }> {
    const owner = await requireEntity(deps.entities, tenantId, input.entity)
    const recipient = await checkedRecipient(
      () =>
        deps.recipientDirectory.ownerOfKey(
          { type: contact.pixKeyType, value: contact.pixKey },
          { tenantId, entityId: owner.id },
        ),
      sanitize(contact.name, 80),
    )
    const now = deps.clock.now()
    const details = pixDetails({
      contact,
      isNew: false,
      amount: Money.of(input.amountCents),
      day: today(now),
      recipient,
    })
    const action: ChatAction = {
      id,
      tenantId,
      threadId: id,
      messageId: id,
      tool: 'SEND_PIX',
      status: 'PENDING',
      entity: input.entity,
      needsEntity: false,
      target: {
        contactId: contact.id,
        amountCents: String(input.amountCents),
      },
      details,
      result: null,
      error: null,
      createdAt: now,
      resolvedAt: null,
    }
    const payee = sanitize(contact.name, 80)
    await deps.chat.saveThread({
      id,
      tenantId,
      scope: input.entity,
      title: `Pix para ${payee}`,
      createdAt: now,
      updatedAt: now,
    })
    await deps.chat.saveMessage({
      id,
      tenantId,
      threadId: id,
      role: 'assistant',
      content: messageText(device, payee, input.note),
      notice: null,
      tools: [],
      createdAt: now,
    })
    return { action, added: await deps.chat.addAction(action) }
  }

  async function audit(action: ChatAction, actor: Actor): Promise<void> {
    await deps.audit.record({
      id: deps.ids.next(),
      tenantId: action.tenantId,
      actor: actor.kind,
      actorId: actor.id,
      requestId: actor.requestId,
      action: 'pix.requested',
      subjectId: action.id,
      rail: null,
      result: 'PENDING',
      details: {
        contactId: action.target.contactId,
        amountCents: Number(action.target.amountCents),
        entity: action.entity,
      },
      at: deps.clock.now(),
    })
  }

  // Sent again on every repeat: the dedupe key drops it once stored, and a
  // request that lost its first alert still reaches the phone.
  async function notify(action: ChatAction, device: string): Promise<void> {
    const owner = await requireEntity(
      deps.entities,
      action.tenantId,
      action.entity as CreatePixRequestInput['entity'],
    )
    await emitAlert(deps.alerts, {
      tenantId: action.tenantId,
      type: 'PIX_REQUESTED',
      entityId: owner.id,
      data: {
        payee: action.details.payee as string,
        amount: formatMoney(Money.of(Number(action.target.amountCents))),
        device,
        threadId: action.threadId,
        actionId: action.id,
      },
      dedupeKey: `PIX_REQUESTED:${action.id}`,
    })
  }

  async function storeOnce(
    tenantId: string,
    id: string,
    input: CreatePixRequestInput,
    device: string,
    actor: Actor,
  ): Promise<ChatAction> {
    const contact = await contactOf(tenantId, input)
    const known = await deps.chat.findAction(tenantId, id)
    if (known) {
      return assertSame(known, input, contact)
    }
    const { action, added } = await propose(
      tenantId,
      id,
      input,
      contact,
      device,
    )
    if (added) {
      await audit(action, actor)
      return action
    }
    const winner = required(await deps.chat.findAction(tenantId, id), 'Request')
    return assertSame(winner, input, contact)
  }

  async function create(
    tenantId: string,
    input: CreatePixRequestInput,
    session: Requester,
    actor: Actor,
  ): Promise<PixRequestView> {
    const device = sanitize(session.deviceName, 80)
    const id = `${prefixOf(session.id)}${input.clientId}`
    const action = await storeOnce(tenantId, id, input, device, actor)
    if (actionStatus(action, deps.clock.now()) === 'PENDING') {
      await notify(action, device).catch(() => undefined)
    }
    return view(action)
  }

  async function get(
    tenantId: string,
    id: string,
    sessionId: string,
  ): Promise<PixRequestView> {
    if (!id.startsWith(prefixOf(sessionId))) {
      throw new NotFoundError('Request')
    }
    return view(required(await deps.chat.findAction(tenantId, id), 'Request'))
  }

  return { create, get }
}
