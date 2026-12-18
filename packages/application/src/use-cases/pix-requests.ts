import { Money, parseHandle, type PixContact } from '@cashdeck/domain'
import {
  type CreatePixRequestInput,
  type PixPurpose,
  type PixRequestView,
} from '@/dtos/pix-requests'
import { ConflictError, NotFoundError } from '@/errors/errors'
import { type ChatAction } from '@/ports/chat'
import { type Actor } from '@/ports/repositories'
import { emitAlert, formatMoney } from '@/use-cases/alert-events'
import { ACTION_TTL_MS, actionStatus } from '@/use-cases/chat/chat'
import { sanitize } from '@/use-cases/chat/hardening'
import { type Deps } from '@/use-cases/deps'
import { ownReceivingAccount } from '@/use-cases/own-receiver'
import { checkedRecipient, pixDetails } from '@/use-cases/pix-transfers'
import { required, requireEntity, today } from '@/use-cases/shared'

// The session that asks, named on the card by its device.
export type Requester = { id: string; deviceName: string }

const prefixOf = (sessionId: string) => `${sessionId}.`

const PURPOSE_NAMES: Record<PixPurpose, string> = {
  PRO_LABORE: 'pró-labore',
  PROFIT_DISTRIBUTION: 'distribuição de lucro',
}

const purposeOf = (action: ChatAction) =>
  (action.target.purpose as PixPurpose | undefined) ?? null

function messageText(
  device: string,
  action: ChatAction,
  note?: string,
): string {
  const purpose = purposeOf(action)
  return [
    `${device} pediu um Pix para ${action.details.payee}.`,
    purpose ? `Finalidade: ${PURPOSE_NAMES[purpose]}.` : '',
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
      purpose: purposeOf(action),
      recipient: action.details.recipient,
      error: action.error,
      expiresAt: new Date(
        action.createdAt.getTime() + ACTION_TTL_MS,
      ).toISOString(),
    }
  }

  // Compared with what the card holds, never with the contact as it is now, so
  // a repeat still finds its answer after the contact changed or is gone.
  function assertSame(
    stored: ChatAction,
    input: CreatePixRequestInput,
  ): ChatAction {
    const sameContact = input.contactId
      ? stored.target.contactId === input.contactId
      : stored.details.contactHandle === parseHandle(input.handle as string)
    const same =
      sameContact &&
      stored.target.amountCents === String(input.amountCents) &&
      stored.entity === input.entity &&
      purposeOf(stored) === (input.purpose ?? null)
    if (!same) {
      throw new ConflictError('This clientId already asked for another Pix.')
    }
    return stored
  }

  async function propose(
    tenantId: string,
    id: string,
    input: CreatePixRequestInput,
  ): Promise<ChatAction> {
    const contact = await contactOf(tenantId, input)
    // A purpose pays the person, so their own directory access answers.
    const asker = await requireEntity(
      deps.entities,
      tenantId,
      input.purpose ? 'PF' : input.entity,
    )
    const recipient = await checkedRecipient(
      () =>
        deps.recipientDirectory.ownerOfKey(
          { type: contact.pixKeyType, value: contact.pixKey },
          { tenantId, entityId: asker.id },
        ),
      sanitize(contact.name, 80),
    )
    const intent = input.purpose && {
      purpose: input.purpose,
      toAccountId: await ownReceivingAccount(deps, asker, recipient),
      billId: deps.ids.next(),
    }
    const now = deps.clock.now()
    const details = pixDetails({
      contact,
      isNew: false,
      amount: Money.of(input.amountCents),
      day: today(now),
      recipient,
    })
    return {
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
        ...intent,
      },
      details,
      result: null,
      error: null,
      createdAt: now,
      resolvedAt: null,
    }
  }

  // Runs only for the request that owns the card, and again on a repeat: the
  // ids come from the action, so what a crash left out is filled in once.
  async function complete(
    action: ChatAction,
    device: string,
    note: string | undefined,
    actor: Actor,
  ): Promise<void> {
    await audit(action, actor)
    const { id, tenantId, createdAt } = action
    if (await deps.chat.findMessage(tenantId, id)) {
      return
    }
    const payee = action.details.payee as string
    await deps.chat.saveThread({
      id,
      tenantId,
      scope: action.entity as CreatePixRequestInput['entity'],
      title: `Pix para ${payee}`,
      createdAt,
      updatedAt: createdAt,
    })
    await deps.chat.saveMessage({
      id,
      tenantId,
      threadId: id,
      role: 'assistant',
      content: messageText(device, action, note),
      notice: null,
      tools: [],
      createdAt,
    })
  }

  async function audit(action: ChatAction, actor: Actor): Promise<void> {
    await deps.audit.recordOnce({
      id: `pix.requested:${action.id}`,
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
  ): Promise<ChatAction> {
    const known = await deps.chat.findAction(tenantId, id)
    if (known) {
      return assertSame(known, input)
    }
    const action = await propose(tenantId, id, input)
    if (await deps.chat.addAction(action)) {
      return action
    }
    const winner = required(await deps.chat.findAction(tenantId, id), 'Request')
    return assertSame(winner, input)
  }

  async function create(
    tenantId: string,
    input: CreatePixRequestInput,
    session: Requester,
    actor: Actor,
  ): Promise<PixRequestView> {
    const device = sanitize(session.deviceName, 80)
    const id = `${prefixOf(session.id)}${input.clientId}`
    const action = await storeOnce(tenantId, id, input)
    await complete(action, device, input.note, actor)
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
