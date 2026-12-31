import { describe, expect, it } from 'vitest'
import { Money } from '@/money/money'
import { proLaboreIrrf } from '@/tax/irrf'

const irrf = (gross: number, inss: number) =>
  proLaboreIrrf(Money.of(gross), Money.of(inss)).cents

describe('proLaboreIrrf', () => {
  it('withholds 380.02 on a 6,000.00 pro-labore with 660.00 of INSS', () => {
    expect(irrf(600_000, 66_000)).toBe(38_002)
  })

  it('is zero at the 5,000.00 gross boundary', () => {
    expect(irrf(500_000, 55_000)).toBe(0)
  })

  it('has no 2026 reduction above 7,350.00', () => {
    expect(irrf(800_000, 88_000)).toBe(104_927)
  })

  it('subtracts the 2026 reduction inside the 5,000.01 to 7,350.00 band', () => {
    expect(irrf(700_000, 77_000)).toBe(75_791)
  })

  it('is zero below the first table bracket', () => {
    expect(irrf(300_000, 33_000)).toBe(0)
  })

  it('is zero for a zero pro-labore and keeps the currency', () => {
    const result = proLaboreIrrf(Money.zero(), Money.zero())
    expect(result.cents).toBe(0)
    expect(result.currency).toBe('BRL')
  })

  it('reads the 22.5% bracket when the base stays under 4,664.68', () => {
    expect(irrf(510_000, 56_100)).toBe(3_581)
  })

  it('answers in the currency of the pro-labore', () => {
    const taxed = proLaboreIrrf(
      Money.of(600_000, 'USD'),
      Money.of(66_000, 'USD'),
    )
    const exempt = proLaboreIrrf(
      Money.of(300_000, 'USD'),
      Money.of(33_000, 'USD'),
    )
    expect([taxed.currency, exempt.currency]).toEqual(['USD', 'USD'])
  })
})
