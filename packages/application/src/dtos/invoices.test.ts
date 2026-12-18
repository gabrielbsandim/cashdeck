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

  it('takes a nine digit NBS code, dotted or not', () => {
    const parse = (nbs: string) => saveIssuerSchema.safeParse({ ...BASE, nbs })
    expect(parse('1.1502.20.00').data?.nbs).toBe('115022000')
    expect(parse('11502200').success).toBe(false)
  })

  it('keeps both codes optional for an older app build', () => {
    const parsed = saveIssuerSchema.parse(BASE)
    expect(parsed.cityCode).toBeUndefined()
    expect(parsed.cTribNac).toBeUndefined()
  })
})
