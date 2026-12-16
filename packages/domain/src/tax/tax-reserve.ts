import { type BillKind } from '@/bills/bill'
import { Money } from '@/money/money'

export type TaxGuide = 'DAS' | 'DARF'

// A null amount is a guide whose month has no revenue to estimate it from.
export type TaxEstimate = { guide: TaxGuide; amount: Money | null }

export type RegisteredGuide = { guide: TaxGuide; amount: Money; paid: boolean }

export type TaxReserveInput = {
  balance: Money
  estimates: readonly TaxEstimate[]
  guides: readonly RegisteredGuide[]
  otherBills: readonly Money[]
}

export type TaxReserveResult = {
  needed: Money
  shortfall: Money
  // An estimate of unknown amount that no registered guide replaces.
  unknownLeft: boolean
}

// Federal collection barcodes name the collecting body in digits 16 to 19:
// the Simples Nacional DAS and the Receita Federal DARF.
const GUIDE_BY_COLLECTOR: Readonly<Record<string, TaxGuide>> = {
  '0328': 'DAS',
  '0385': 'DARF',
}
const GOVERNMENT_PREFIX = '85'
const LINE_LENGTH = 48

const barcodeOf = (digits: string) =>
  digits.length === LINE_LENGTH
    ? [0, 12, 24, 36].map(start => digits.slice(start, start + 11)).join('')
    : digits

export function taxGuideOf(
  kind: BillKind,
  code: string | null,
): TaxGuide | null {
  if (kind === 'DARF_NO_BARCODE') {
    return 'DARF'
  }
  if (kind !== 'TAX_BARCODE' || !code) {
    return null
  }
  const barcode = barcodeOf(code.replace(/\D/g, ''))
  if (!barcode.startsWith(GOVERNMENT_PREFIX)) {
    return null
  }
  return GUIDE_BY_COLLECTOR[barcode.slice(15, 19)] ?? null
}

const total = (values: readonly Money[]) =>
  values.reduce((sum, value) => sum.add(value), Money.zero())

// A registered guide replaces the estimate of its kind, so a guide is never
// counted twice; a paid one replaces it without adding to the need.
export function taxReserveShortfall(input: TaxReserveInput): TaxReserveResult {
  const registered = new Set(input.guides.map(guide => guide.guide))
  const open = input.estimates.filter(
    estimate => !registered.has(estimate.guide),
  )
  const needed = total([
    ...input.guides.filter(guide => !guide.paid).map(guide => guide.amount),
    ...open.flatMap(estimate => (estimate.amount ? [estimate.amount] : [])),
    ...input.otherBills,
  ])
  const gap = needed.subtract(input.balance)
  return {
    needed,
    shortfall: gap.isPositive() ? gap : Money.zero(),
    unknownLeft: open.some(estimate => estimate.amount === null),
  }
}
