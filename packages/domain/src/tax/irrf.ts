import { Money } from '@/money/money'

// The monthly withholding table in force since May 2025 (Lei 15.191/2025),
// rates in thousandths so the tax stays in integer cents.
type Bracket = { rate: number; deduction: number }
const BRACKETS: readonly (Bracket & { upTo: number })[] = [
  { upTo: 242_880, rate: 0, deduction: 0 },
  { upTo: 282_665, rate: 75, deduction: 18_216 },
  { upTo: 375_105, rate: 150, deduction: 39_416 },
  { upTo: 466_468, rate: 225, deduction: 67_549 },
]
const TOP_BRACKET: Bracket = { rate: 275, deduction: 90_873 }

// Taken instead of the INSS when larger, as the payroll systems do.
export const IRRF_SIMPLIFIED_DISCOUNT_CENTS = 60_720

// The 2026 reduction (Lei 15.270/2025) clears pay up to 5,000.00 and tapers
// out at 7,350.00 by 978.62 minus 0.133145 of the gross.
const EXEMPT_UP_TO_CENTS = 500_000
const TAPER_UP_TO_CENTS = 735_000
const TAPER_BASE_MICROS = 97_862_000_000
const TAPER_RATE_MICROS = 133_145

function tableTax(base: number): number {
  const bracket =
    BRACKETS.find(candidate => base <= candidate.upTo) ?? TOP_BRACKET
  return Math.max(
    Math.round((base * bracket.rate) / 1000) - bracket.deduction,
    0,
  )
}

function reduction(gross: number, tax: number): number {
  if (gross > TAPER_UP_TO_CENTS) {
    return 0
  }
  const taper = Math.round(
    (TAPER_BASE_MICROS - gross * TAPER_RATE_MICROS) / 1_000_000,
  )
  return Math.min(Math.max(taper, 0), tax)
}

export function proLaboreIrrf(proLabore: Money, inss: Money): Money {
  const gross = Math.max(proLabore.cents, 0)
  if (gross <= EXEMPT_UP_TO_CENTS) {
    return Money.zero(proLabore.currency)
  }
  const deduction = Math.max(inss.cents, IRRF_SIMPLIFIED_DISCOUNT_CENTS)
  const tax = tableTax(Math.max(gross - deduction, 0))
  return Money.of(tax - reduction(gross, tax), proLabore.currency)
}
