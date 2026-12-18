import {
  addDays,
  type Bill,
  CASH_ACCOUNT_TYPES,
  daysBetween,
  type LocalDate,
  type Money,
  type Transaction,
} from '@cashdeck/domain'
import { type PixPurpose } from '@/dtos/pix-requests'
import { type ChatAction } from '@/ports/chat'
import { type InternalTransfer } from '@/ports/records'
import { type Deps } from '@/use-cases/deps'
import {
  PIX_TRANSFER_PREFIX,
  requireEntity,
  startOfDay,
  today,
} from '@/use-cases/shared'

type SweepDeps = Pick<
  Deps,
  | 'entities'
  | 'accounts'
  | 'bills'
  | 'chat'
  | 'transfers'
  | 'transactions'
  | 'audit'
  | 'clock'
>

export type TransferSweepResult = { recorded: number; linked: number }

const DAY_MS = 86_400_000
const PURPOSE_DAYS = 60
const LINK_DAYS = 30
const MATCH_DAYS = 2
// A preview confirmed on another day may sit this far from its transfer.
const LINKED_DAYS = 4

type Leg = { accountId: string; amount: Money }

type PaidPix = { transferId: string; action: ChatAction; bill: Bill }

const legsOf = (transfer: InternalTransfer): [Leg, Leg] => [
  { accountId: transfer.fromAccountId, amount: transfer.amount.negate() },
  { accountId: transfer.toAccountId, amount: transfer.amount },
]

function closestTo(
  day: LocalDate,
  lines: readonly Transaction[],
): Transaction | undefined {
  const distance = (line: Transaction) =>
    Math.abs(daysBetween(day, line.bookedOn))
  return [...lines].sort(
    (a, b) => distance(a) - distance(b) || a.id.localeCompare(b.id),
  )[0]
}

// Waits for the debit line instead of the payment itself: the balance and the
// record then move together, and the monthly close never offers money twice.
export function makeTransferSweep(deps: SweepDeps) {
  async function legIsLinked(
    transfer: InternalTransfer,
    leg: Leg,
  ): Promise<boolean> {
    const day = today(transfer.at)
    const lines = await deps.transactions.all(transfer.tenantId, {
      accountIds: [leg.accountId],
      from: addDays(day, -LINKED_DAYS),
      to: addDays(day, LINKED_DAYS),
    })
    return lines.some(line => line.transferGroupId === transfer.id)
  }

  async function linkLeg(
    transfer: InternalTransfer,
    leg: Leg,
    ownTaxIds: readonly string[],
  ): Promise<number> {
    if (await legIsLinked(transfer, leg)) {
      return 0
    }
    const day = today(transfer.at)
    const lines = await deps.transactions.all(transfer.tenantId, {
      accountIds: [leg.accountId],
      from: addDays(day, -MATCH_DAYS),
      to: addDays(day, MATCH_DAYS),
    })
    const line = closestTo(
      day,
      lines.filter(
        tx =>
          tx.transferGroupId === null &&
          !tx.provisional &&
          tx.amount.equals(leg.amount) &&
          (tx.counterparty === null || ownTaxIds.includes(tx.counterparty)),
      ),
    )
    const claimed =
      line &&
      (await deps.transactions.claimForTransfer(
        transfer.tenantId,
        line.id,
        transfer.id,
      ))
    return claimed ? 1 : 0
  }

  async function linkTransfer(
    transfer: InternalTransfer,
    ownTaxIds: readonly string[],
  ): Promise<number> {
    const [debit, credit] = legsOf(transfer)
    const debits = await linkLeg(transfer, debit, ownTaxIds)
    return debits + (await linkLeg(transfer, credit, ownTaxIds))
  }

  async function handTransferFor(
    { action, bill }: PaidPix,
    paidOn: LocalDate,
    taken: ReadonlySet<string>,
  ): Promise<InternalTransfer | null> {
    const near = await deps.transfers.list(bill.tenantId, {
      from: startOfDay(addDays(paidOn, -MATCH_DAYS)),
      to: startOfDay(addDays(paidOn, MATCH_DAYS + 1)),
    })
    const alike = near.filter(
      transfer =>
        !transfer.id.startsWith(PIX_TRANSFER_PREFIX) &&
        !taken.has(transfer.id) &&
        transfer.kind === action.target.purpose &&
        transfer.amount.equals(bill.amount),
    )
    for (const transfer of alike) {
      if (!(await legIsLinked(transfer, legsOf(transfer)[0]))) {
        return transfer
      }
    }
    return null
  }

  async function debitLine(
    { transferId, action, bill }: PaidPix,
    paidOn: LocalDate,
    personTaxId: string,
  ): Promise<Transaction | undefined> {
    const accounts = await deps.accounts.listByEntity(
      bill.tenantId,
      bill.entityId,
    )
    const lines = await deps.transactions.all(bill.tenantId, {
      accountIds: accounts
        .filter(account => CASH_ACCOUNT_TYPES.includes(account.type))
        .map(account => account.id),
      from: today(action.createdAt),
      to: addDays(paidOn, MATCH_DAYS),
    })
    const exact = lines.filter(
      tx => !tx.provisional && tx.amount.equals(bill.amount.negate()),
    )
    return (
      exact.find(tx => tx.transferGroupId === transferId) ??
      closestTo(
        paidOn,
        exact.filter(
          tx =>
            tx.transferGroupId === null &&
            (tx.counterparty === null || tx.counterparty === personTaxId),
        ),
      )
    )
  }

  async function audit(transfer: InternalTransfer, billId: string) {
    await deps.audit.recordOnce({
      id: `transfer.recorded:${billId}`,
      tenantId: transfer.tenantId,
      actor: 'SYSTEM',
      action: 'transfer.recorded',
      subjectId: transfer.id,
      rail: null,
      result: 'RECORDED',
      details: {
        billId,
        kind: transfer.kind,
        amountCents: transfer.amount.cents,
      },
      at: deps.clock.now(),
    })
  }

  // The line is claimed before the transfer exists, so a stop in between
  // leaves a claim the next sweep recognises and completes.
  async function record(
    pix: PaidPix,
    line: Transaction,
  ): Promise<InternalTransfer | null> {
    const { transferId, action, bill } = pix
    const claimed = await deps.transactions.claimForTransfer(
      bill.tenantId,
      line.id,
      transferId,
    )
    if (!claimed) {
      return null
    }
    const transfer: InternalTransfer = {
      id: transferId,
      tenantId: bill.tenantId,
      kind: action.target.purpose as PixPurpose,
      amount: bill.amount,
      at: startOfDay(line.bookedOn),
      rail: 'PIX',
      fromAccountId: line.accountId,
      toAccountId: action.target.toAccountId as string,
      document: null,
    }
    await deps.transfers.save(transfer)
    await audit(transfer, bill.id)
    return transfer
  }

  async function settle(
    action: ChatAction,
    taken: Set<string>,
    personTaxId: string,
  ): Promise<InternalTransfer | null> {
    const { tenantId } = action
    const billId = action.target.billId as string
    const transferId = `${PIX_TRANSFER_PREFIX}${billId}`
    const known = await deps.transfers.findById(tenantId, transferId)
    if (known) {
      await audit(known, billId)
      return null
    }
    const bill = await deps.bills.findById(tenantId, billId)
    if (bill?.status !== 'PAID' || !bill.paidAt || bill.paidBy === 'USER') {
      return null
    }
    const pix = { transferId, action, bill }
    const paidOn = today(bill.paidAt)
    const line = await debitLine(pix, paidOn, personTaxId)
    const resuming = line?.transferGroupId === transferId
    const byHand = resuming ? null : await handTransferFor(pix, paidOn, taken)
    if (byHand) {
      taken.add(byHand.id)
      return null
    }
    return line ? record(pix, line) : null
  }

  return async function sweepTransfers(
    tenantId: string,
  ): Promise<TransferSweepResult> {
    const now = deps.clock.now()
    const day = today(now)
    const since = new Date(now.getTime() - PURPOSE_DAYS * DAY_MS)
    const [company, person] = await Promise.all([
      requireEntity(deps.entities, tenantId, 'PJ'),
      requireEntity(deps.entities, tenantId, 'PF'),
    ])
    const ownTaxIds = [company.taxId.value, person.taxId.value]
    const result: TransferSweepResult = { recorded: 0, linked: 0 }
    const failures: string[] = []
    const attempt = async (id: string, work: () => Promise<void>) => {
      await work().catch(error => failures.push(`${id}: ${String(error)}`))
    }

    const transfers = await deps.transfers.list(tenantId, {
      from: startOfDay(addDays(day, -LINK_DAYS)),
      to: startOfDay(addDays(day, 1)),
    })
    for (const transfer of transfers) {
      await attempt(transfer.id, async () => {
        result.linked += await linkTransfer(transfer, ownTaxIds)
      })
    }

    const actions = await deps.chat.listActionsByTool(
      tenantId,
      'SEND_PIX',
      since,
    )
    const taken = new Set<string>()
    for (const action of actions.filter(item => item.target.purpose)) {
      await attempt(action.id, async () => {
        const transfer = await settle(action, taken, person.taxId.value)
        result.recorded += transfer ? 1 : 0
        result.linked += transfer ? await linkTransfer(transfer, ownTaxIds) : 0
      })
    }
    if (failures.length > 0) {
      throw new Error(`Transfers left for later: ${failures.join('; ')}`)
    }
    return result
  }
}
