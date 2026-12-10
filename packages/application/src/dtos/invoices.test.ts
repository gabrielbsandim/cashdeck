import { describe, expect, it } from 'vitest'
import { saveIssuerSchema } from '@/dtos/invoices'

const BASE = {
  kind: 'NATIONAL' as const,
  city: 'Cidade Exemplo',
  municipalRegistration: '12345',
  serviceCode: '01.07',
}

describe('saveIssuerSchema fiscal codes', () => {
  it('rejects a city code that is not seven digits', () => {
    for (const cityCode of ['353060', '35306000', '35306A0', '']) {
      expect(saveIssuerSchema.safeParse({ ...BASE, cityCode }).success).toBe(
        false,
      )
    }
  })

  it('accepts a seven digit city code', () => {
    const parsed = saveIssuerSchema.parse({ ...BASE, cityCode: '3550308' })
    expect(parsed.cityCode).toBe('3550308')
  })

  it('rejects a national service code that is not six digits after the dots', () => {
    for (const cTribNac of ['01070', '0107011', '01.07', '0107A1']) {
      expect(saveIssuerSchema.safeParse({ ...BASE, cTribNac }).success).toBe(
        false,
      )
    }
  })

  it('strips the dots from a national service code', () => {
    expect(
      saveIssuerSchema.parse({ ...BASE, cTribNac: '01.07.01' }).cTribNac,
    ).toBe('010701')
    expect(
      saveIssuerSchema.parse({ ...BASE, cTribNac: '010701' }).cTribNac,
    ).toBe('010701')
  })

  it('keeps both codes optional for an older app build', () => {
    const parsed = saveIssuerSchema.parse(BASE)
    expect(parsed.cityCode).toBeUndefined()
    expect(parsed.cTribNac).toBeUndefined()
  })
})
