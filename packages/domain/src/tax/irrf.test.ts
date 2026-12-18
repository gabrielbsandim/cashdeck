import { describe, expect, it } from 'vitest'
import { Money } from '@/money/money'
import { proLaboreIrrf } from '@/tax/irrf'

const irrf = (gross: number, inss: number) =>
  proLaboreIrrf(Money.of(gross), Money.of(inss)).cents

describe('proLaboreIrrf', () => {
  it('withholds 190.47 on a 5,500.00 pro-labore with 605.00 of INSS', () => {
    expect(irrf(550_000, 60_500)).toBe(19_047)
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
      Money.of(550_000, 'USD'),
      Money.of(60_500, 'USD'),
    )
    const exempt = proLaboreIrrf(
      Money.of(300_000, 'USD'),
      Money.of(33_000, 'USD'),
    )
    expect([taxed.currency, exempt.currency]).toEqual(['USD', 'USD'])
  })
})
