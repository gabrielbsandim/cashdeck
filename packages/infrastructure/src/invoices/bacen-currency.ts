// BACEN currency codes for an export; others are refused until mapped.
const BACEN_CURRENCY: Record<string, string> = { USD: '220', EUR: '978' }

export function bacenCurrency(iso: string): string | null {
  return Object.hasOwn(BACEN_CURRENCY, iso) ? BACEN_CURRENCY[iso]! : null
}
