import { describe, expect, it } from 'vitest'
import { bacenCurrency, isoCurrency } from '@/invoices/bacen-currency'

describe('bacenCurrency', () => {
  it.each([
    ['USD', '220'],
    ['EUR', '978'],
  ])('maps %s to the BACEN code %s', (iso, code) => {
    expect(bacenCurrency(iso)).toBe(code)
  })

  it.each(['JPY', 'BRL', '', 'usd'])('returns null for %j', iso => {
    expect(bacenCurrency(iso)).toBeNull()
  })
})

describe('isoCurrency', () => {
  it('reads back a mapped code and nothing else', () => {
    expect(isoCurrency('220')).toBe('USD')
    expect(isoCurrency('978')).toBe('EUR')
    expect(isoCurrency('470')).toBeNull()
    expect(isoCurrency('')).toBeNull()
  })
})
