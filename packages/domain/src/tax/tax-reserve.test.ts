import { describe, expect, it } from 'vitest'
import { Money } from '@/money/money'
import { type TaxEstimate, taxReserveShortfall } from '@/tax/tax-reserve'

const das = (cents: number): TaxEstimate => ({
  guide: 'DAS',
  amount: Money.of(cents),
})
const inss = (cents: number): TaxEstimate => ({
  guide: 'INSS',
  amount: Money.of(cents),
})
const reais = (...cents: number[]) => cents.map(value => Money.of(value))

function run(input: {
  balance?: number
  estimates?: TaxEstimate[]
  taxBills?: number[]
  otherBills?: number[]
}) {
  const result = taxReserveShortfall({
    balance: Money.of(input.balance ?? 0),
    estimates: input.estimates ?? [],
    taxBills: reais(...(input.taxBills ?? [])),
    otherBills: reais(...(input.otherBills ?? [])),
  })
  return { needed: result.needed.cents, shortfall: result.shortfall.cents }
}

describe('taxReserveShortfall', () => {
  it('needs nothing and falls short of nothing when there is nothing to pay', () => {
    expect(run({})).toEqual({ needed: 0, shortfall: 0 })
  })

  it('counts every estimate and every other bill when no guide is registered', () => {
    expect(
      run({
        estimates: [das(120_000), inss(55_000)],
        otherBills: [20_000, 5_000],
      }),
    ).toEqual({ needed: 200_000, shortfall: 200_000 })
  })

  it('criterion 2: a DAS bill replaces the DAS estimate instead of adding to it', () => {
    expect(
      run({ estimates: [das(120_000), inss(55_000)], taxBills: [116_991] }),
    ).toEqual({ needed: 171_991, shortfall: 171_991 })
  })

  it('counts a registered bill in full when it is far above the estimate it cancels', () => {
    expect(run({ estimates: [das(100_000)], taxBills: [500_000] })).toEqual({
      needed: 500_000,
      shortfall: 500_000,
    })
  })

  it('cancels the estimate nearest in amount, whichever guide it is', () => {
    expect(
      run({ estimates: [das(120_000), inss(55_000)], taxBills: [56_000] }),
    ).toEqual({ needed: 176_000, shortfall: 176_000 })
  })

  it('lets each estimate be cancelled once, whatever the order of the bills', () => {
    const estimates = [das(120_000), inss(55_000)]
    const forward = run({ estimates, taxBills: [55_500, 120_500] })
    const backward = run({ estimates, taxBills: [120_500, 55_500] })
    expect(forward).toEqual({ needed: 176_000, shortfall: 176_000 })
    expect(backward).toEqual(forward)
  })

  it('counts a tax bill in full once every estimate is cancelled', () => {
    expect(run({ estimates: [das(100)], taxBills: [100, 100] })).toEqual({
      needed: 200,
      shortfall: 200,
    })
  })

  it('counts tax bills in full when there is no estimate at all', () => {
    expect(run({ taxBills: [100, 250] })).toEqual({
      needed: 350,
      shortfall: 350,
    })
  })

  it('adds the other bills on top of the tax guides', () => {
    expect(
      run({
        estimates: [inss(55_000)],
        taxBills: [116_991],
        otherBills: [20_000],
      }),
    ).toEqual({ needed: 136_991, shortfall: 136_991 })
  })

  it('floors the shortfall at zero when the balance covers the need', () => {
    expect(run({ balance: 500_000, estimates: [inss(55_000)] })).toEqual({
      needed: 55_000,
      shortfall: 0,
    })
  })

  it('has no shortfall when the balance equals the need to the cent', () => {
    expect(run({ balance: 55_000, estimates: [inss(55_000)] })).toEqual({
      needed: 55_000,
      shortfall: 0,
    })
  })

  it('has a one cent shortfall when the balance is one cent short', () => {
    expect(run({ balance: 54_999, estimates: [inss(55_000)] })).toEqual({
      needed: 55_000,
      shortfall: 1,
    })
  })

  it('sums in cents without drifting', () => {
    expect(run({ otherBills: [10, 20, 1, 2, 3], balance: 0 })).toEqual({
      needed: 36,
      shortfall: 36,
    })
    expect(run({ otherBills: [1, 1, 1], taxBills: [1] }).needed).toBe(4)
  })

  it('keeps the shortfall positive and exact against a partial balance', () => {
    expect(
      run({ balance: 100_001, estimates: [das(120_000), inss(55_000)] }),
    ).toEqual({ needed: 175_000, shortfall: 74_999 })
  })
})

describe('taxReserveShortfall with a guide of unknown amount', () => {
  const unknownDas: TaxEstimate = { guide: 'DAS', amount: null }

  it('lets the largest registered guide stand for the unknown estimate', () => {
    expect(
      run({ estimates: [unknownDas, inss(55_000)], taxBills: [116_991] }),
    ).toEqual({ needed: 171_991, shortfall: 171_991 })
  })

  it('adds nothing for an unknown estimate no guide stands for', () => {
    expect(run({ estimates: [unknownDas, inss(55_000)] })).toEqual({
      needed: 55_000,
      shortfall: 55_000,
    })
  })

  it('matches a guide no larger than a known estimate to that estimate', () => {
    const result = taxReserveShortfall({
      balance: Money.zero(),
      estimates: [unknownDas, inss(30_000)],
      taxBills: reais(30_000),
      otherBills: [],
    })
    expect([result.needed.cents, result.unknownLeft]).toEqual([30_000, true])
  })

  it('says whether an unknown estimate is left without a guide', () => {
    const covered = taxReserveShortfall({
      balance: Money.zero(),
      estimates: [unknownDas],
      taxBills: reais(116_991),
      otherBills: [],
    })
    expect(covered.unknownLeft).toBe(false)
  })
})

describe('taxReserveShortfall with guides already paid', () => {
  it('lets a paid guide cancel its estimate without asking for it again', () => {
    const result = taxReserveShortfall({
      balance: Money.of(30_000),
      estimates: [das(120_000), inss(30_000)],
      taxBills: reais(30_000),
      paidTaxBills: reais(119_000),
      otherBills: [],
    })
    expect([result.needed.cents, result.shortfall.cents]).toEqual([30_000, 0])
  })

  it('lets a paid guide stand for an unknown estimate', () => {
    const result = taxReserveShortfall({
      balance: Money.zero(),
      estimates: [{ guide: 'DAS', amount: null }],
      taxBills: [],
      paidTaxBills: reais(116_991),
      otherBills: [],
    })
    expect([result.needed.cents, result.unknownLeft]).toEqual([0, false])
  })
})
