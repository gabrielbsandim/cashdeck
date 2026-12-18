import { describe, expect, it } from 'vitest'
import { Money } from '@/money/money'
import { planMonthlyClose } from '@/tax/monthly-close'

type Input = Partial<Parameters<typeof planMonthlyClose>[0]>

const NET = 470_500

function plan(input: Input = {}) {
  return planMonthlyClose({
    cash: Money.of(1_000_000),
    reserve: Money.of(196_538),
    pending: Money.zero(),
    proLaboreGross: Money.of(550_000),
    revenueKnown: true,
    recorded: { proLabore: Money.zero(), distribution: Money.zero() },
    ...input,
  })
}

describe('planMonthlyClose', () => {
  it('criterion 1: the pro-labore is the gross less INSS and IRRF', () => {
    const result = plan()

    expect(result.proLabore.amount.cents).toBe(NET)
    expect(result.proLabore.recorded.cents).toBe(0)
    expect(result.proLabore.left.cents).toBe(NET)
  })

  it('criterion 1: the distribution is what cash leaves after reserve, bills and the pro-labore', () => {
    const result = plan({ cash: Money.of(1_000_000) })

    expect(result.distribution.left?.cents).toBe(332_962)
    expect(result.distribution.amount?.cents).toBe(332_962)
    expect(result.distribution.recorded.cents).toBe(0)
  })

  it('criterion 1: pending bills lower the distribution', () => {
    const result = plan({ pending: Money.of(20_000) })

    expect(result.distribution.left?.cents).toBe(312_962)
  })

  it('criterion 4: a pro-labore already sent shrinks its left and leaves the distribution unchanged once the transfer has left cash', () => {
    const result = plan({
      cash: Money.of(900_000),
      recorded: { proLabore: Money.of(100_000), distribution: Money.zero() },
    })

    expect(result.proLabore.recorded.cents).toBe(100_000)
    expect(result.proLabore.left.cents).toBe(NET - 100_000)
    expect(result.distribution.left?.cents).toBe(332_962)
  })

  it('criterion 4: the distribution amount is what was sent plus what is left', () => {
    const result = plan({
      recorded: { proLabore: Money.zero(), distribution: Money.of(50_000) },
    })

    expect(result.distribution.recorded.cents).toBe(50_000)
    expect(result.distribution.left?.cents).toBe(332_962)
    expect(result.distribution.amount?.cents).toBe(382_962)
  })

  it('criterion 4 boundary: the full net sent leaves nothing of the pro-labore', () => {
    const result = plan({
      recorded: { proLabore: Money.of(NET), distribution: Money.zero() },
    })

    expect(result.proLabore.left.cents).toBe(0)
  })

  it('criterion 5: more pro-labore sent than the net never leaves a negative', () => {
    const result = plan({
      recorded: { proLabore: Money.of(NET + 1), distribution: Money.zero() },
    })

    expect(result.proLabore.left.cents).toBe(0)
    expect(result.proLabore.recorded.cents).toBe(NET + 1)
  })

  it('criterion 5: cash below the need leaves a zero distribution, never negative', () => {
    const result = plan({ cash: Money.of(100_000) })

    expect(result.distribution.left?.cents).toBe(0)
    expect(result.distribution.amount?.cents).toBe(0)
  })

  it('criterion 5 boundary: cash exactly at the need leaves zero', () => {
    const result = plan({ cash: Money.of(196_538 + NET) })

    expect(result.distribution.left?.cents).toBe(0)
  })

  it('criterion 5 boundary: one cent above the need leaves one cent', () => {
    const result = plan({ cash: Money.of(196_538 + NET + 1) })

    expect(result.distribution.left?.cents).toBe(1)
  })

  it('criterion 8: no pro-labore gross gives a zero first step', () => {
    const result = plan({ proLaboreGross: null })

    expect(result.proLabore.amount.cents).toBe(0)
    expect(result.proLabore.left.cents).toBe(0)
    expect(result.distribution.left?.cents).toBe(1_000_000 - 196_538)
  })

  it('criterion 8: a gross inside the IRRF exemption pays INSS only', () => {
    const result = plan({ proLaboreGross: Money.of(200_000) })

    expect(result.proLabore.amount.cents).toBe(178_000)
  })

  it('rounds a net with few cents up to the next whole real', () => {
    const result = plan({ proLaboreGross: Money.of(650_000) })

    expect(result.proLabore.amount.cents).toBe(521_700)
  })

  it('criterion 8: unknown revenue leaves the distribution amount and left null', () => {
    const result = plan({
      revenueKnown: false,
      recorded: { proLabore: Money.zero(), distribution: Money.of(10_000) },
    })

    expect(result.distribution.amount).toBeNull()
    expect(result.distribution.left).toBeNull()
    expect(result.distribution.recorded.cents).toBe(10_000)
    expect(result.proLabore.amount.cents).toBe(NET)
  })
})
