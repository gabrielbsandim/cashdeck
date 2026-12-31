import { describe, expect, it } from 'vitest'
import { Money } from '@/money/money'
import {
  type RegisteredGuide,
  type TaxEstimate,
  taxGuideOf,
  taxReserveShortfall,
} from '@/tax/tax-reserve'

const das = (cents: number | null): TaxEstimate => ({
  guide: 'DAS',
  amount: cents === null ? null : Money.of(cents),
})
const darf = (cents: number): TaxEstimate => ({
  guide: 'DARF',
  amount: Money.of(cents),
})
const guide = (
  kind: RegisteredGuide['guide'],
  cents: number,
  paid = false,
): RegisteredGuide => ({ guide: kind, amount: Money.of(cents), paid })

function run(input: {
  balance?: number
  estimates?: TaxEstimate[]
  guides?: RegisteredGuide[]
  otherBills?: number[]
}) {
  const result = taxReserveShortfall({
    balance: Money.of(input.balance ?? 0),
    estimates: input.estimates ?? [],
    guides: input.guides ?? [],
    otherBills: (input.otherBills ?? []).map(cents => Money.of(cents)),
  })
  return {
    needed: result.needed.cents,
    shortfall: result.shortfall.cents,
    unknownLeft: result.unknownLeft,
  }
}

// Fictional collection barcodes: segment 5, collector in digits 16 to 19.
const barcode = (collector: string, segment = '5') =>
  `8${segment}86000001169${'91'}${collector}${'0'.repeat(25)}`

describe('taxGuideOf', () => {
  it('reads the DAS and the DARF from the collector of a federal barcode', () => {
    expect(taxGuideOf('TAX_BARCODE', barcode('0328'))).toBe('DAS')
    expect(taxGuideOf('TAX_BARCODE', barcode('0385'))).toBe('DARF')
  })

  it('reads the collector from a digitable line with its check digits', () => {
    const plain = barcode('0328')
    const line = [0, 11, 22, 33]
      .map(start => `${plain.slice(start, start + 11)}9`)
      .join('')
    expect(taxGuideOf('TAX_BARCODE', line)).toBe('DAS')
    expect(taxGuideOf('TAX_BARCODE', line.replace(/^(\d{12})/, '$1 '))).toBe(
      'DAS',
    )
  })

  it('treats a DARF without a barcode as a DARF', () => {
    expect(taxGuideOf('DARF_NO_BARCODE', null)).toBe('DARF')
  })

  it('ignores other collectors, other segments, other kinds and a missing code', () => {
    expect(taxGuideOf('TAX_BARCODE', barcode('0179'))).toBeNull()
    expect(taxGuideOf('TAX_BARCODE', barcode('0328', '1'))).toBeNull()
    expect(taxGuideOf('BOLETO', barcode('0328'))).toBeNull()
    expect(taxGuideOf('TAX_BARCODE', null)).toBeNull()
  })
})

describe('taxReserveShortfall', () => {
  it('needs nothing when there is nothing to pay', () => {
    expect(run({})).toEqual({ needed: 0, shortfall: 0, unknownLeft: false })
  })

  it('counts every estimate and every other bill when no guide is registered', () => {
    expect(
      run({
        estimates: [das(120_000), darf(55_000)],
        otherBills: [20_000, 5_000],
      }),
    ).toEqual({ needed: 200_000, shortfall: 200_000, unknownLeft: false })
  })

  it('replaces the DAS estimate with the registered DAS, never summing both', () => {
    expect(
      run({
        estimates: [das(120_000), darf(55_000)],
        guides: [guide('DAS', 118_250)],
      }).needed,
    ).toBe(173_250)
  })

  it('replaces the DARF estimate with a registered DARF of any amount', () => {
    expect(
      run({
        estimates: [das(120_000), darf(55_000)],
        guides: [guide('DARF', 104_002)],
      }).needed,
    ).toBe(224_002)
  })

  it('counts every registered guide of a kind against its one estimate', () => {
    expect(
      run({
        estimates: [darf(55_000)],
        guides: [guide('DARF', 30_000), guide('DARF', 20_000)],
      }).needed,
    ).toBe(50_000)
  })

  it('lets a paid guide replace its estimate without adding to the need', () => {
    expect(
      run({
        balance: 30_000,
        estimates: [das(120_000), darf(30_000)],
        guides: [guide('DAS', 119_000, true)],
      }),
    ).toEqual({ needed: 30_000, shortfall: 0, unknownLeft: false })
  })

  it('adds nothing for an unknown estimate and says it is left', () => {
    expect(run({ estimates: [das(null), darf(55_000)] })).toEqual({
      needed: 55_000,
      shortfall: 55_000,
      unknownLeft: true,
    })
  })

  it('lets only a DAS stand for an unknown DAS', () => {
    const withDarf = run({
      estimates: [das(null), darf(55_000)],
      guides: [guide('DARF', 104_002)],
    })
    const withDas = run({
      estimates: [das(null), darf(55_000)],
      guides: [guide('DAS', 118_250)],
    })
    expect(withDarf).toEqual({
      needed: 104_002,
      shortfall: 104_002,
      unknownLeft: true,
    })
    expect(withDas).toEqual({
      needed: 173_250,
      shortfall: 173_250,
      unknownLeft: false,
    })
  })

  it('floors the shortfall at zero and is exact to the cent', () => {
    expect(run({ balance: 55_000, estimates: [darf(55_000)] }).shortfall).toBe(
      0,
    )
    expect(run({ balance: 54_999, estimates: [darf(55_000)] }).shortfall).toBe(
      1,
    )
    expect(run({ otherBills: [10, 20, 1, 2, 3] }).needed).toBe(36)
  })
})
