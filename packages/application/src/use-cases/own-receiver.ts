import { type FinancialEntity, ValidationError } from '@cashdeck/domain'
import { type ChatRecipient } from '@/ports/chat'
import { type Institution } from '@/ports/records'
import { type Deps } from '@/use-cases/deps'
import { matchConnector } from '@/use-cases/institution-match'
import { institutionsOf } from '@/use-cases/shared'

const HELP =
  'Ask without a purpose and record the transfer by hand in the monthly close.'

const firstName = (name: string) =>
  name
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim()
    .split(/\s+/)[0]

// The directory hides part of a person's tax id: `***.456.789-**`.
function fitsTaxId(shown: string, taxId: string): boolean {
  const marks = shown.replace(/[^\d*]/g, '')
  return (
    marks.length === taxId.length &&
    /\d{6}/.test(marks) &&
    [...marks].every((mark, at) => mark === '*' || mark === taxId[at])
  )
}

// The one personal account a pro-labore or profit Pix lands in. Anything less
// than certain is refused, since the transfer is later recorded with no review.
export async function ownReceivingAccount(
  deps: Pick<Deps, 'accounts' | 'institutions'>,
  person: FinancialEntity,
  recipient: ChatRecipient,
): Promise<string> {
  const { taxId, bank } = recipient
  if (!recipient.verified || !taxId || !bank) {
    throw new ValidationError(
      `The owner or the bank of this Pix key could not be verified. ${HELP}`,
    )
  }
  if (!fitsTaxId(taxId, person.taxId.value)) {
    throw new ValidationError(
      `A pro-labore or profit Pix goes to the person who owns the company. ${HELP}`,
    )
  }
  const accounts = (
    await deps.accounts.listByEntity(person.tenantId, person.id)
  ).filter(
    account =>
      account.type === 'CHECKING' &&
      (!account.holder || firstName(account.holder) === firstName(person.name)),
  )
  const institutions = await institutionsOf(deps, person.tenantId, accounts)
  const known = [...institutions.values()].filter(
    (institution): institution is Institution => institution !== null,
  )
  const owner = matchConnector(bank, known)
  const matching = accounts.filter(
    account => account.institutionId === owner?.id,
  )
  const [only, other] = matching
  if (!only || other) {
    throw new ValidationError(
      `This Pix key does not lead to exactly one personal account. ${HELP}`,
    )
  }
  return only.id
}
