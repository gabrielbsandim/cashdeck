import { ValidationError } from '@cashdeck/domain'
import { describe, expect, it } from 'vitest'
import { serializeCanonical } from '@/invoices/sefin/canonical-xml'
import { buildDps, type DpsInput } from '@/invoices/sefin/dps-xml'

const OPTIONS = { appVersion: 'cashdeck-1.0' }

function input(overrides: Partial<DpsInput> = {}): DpsInput {
  return {
    environment: 'homologation',
    issuedAt: new Date('2026-12-10T13:45:20.000Z'),
    competence: new Date('2026-12-01T03:00:00.000Z'),
    series: '1',
    number: 7,
    prestador: {
      cnpj: '11222333000181',
      cityCode: '3550308',
      simplesOption: 3,
      specialRegime: 0,
      simplesRatePercent: 6,
    },
    tomador: { name: 'Example Inc', nif: 'NIF-123456789' },
    service: { cTribNac: '010101', description: 'Software development' },
    amountCents: 100_000,
    ...overrides,
  }
}

const EXPORT = {
  currencyCode: '220',
  amountForeignCents: 20_000,
  mode: 1,
  link: 0,
}

describe('dps guards', () => {
  it('refuses an export with no country for its result', () => {
    expect(() => buildDps(input({ export: EXPORT }), OPTIONS)).toThrow(
      ValidationError,
    )
  })

  it('takes the result country from the place of service', () => {
    const xml = serializeCanonical(
      buildDps(
        input({
          export: EXPORT,
          service: {
            cTribNac: '010101',
            description: 'Software development',
            placeOfServiceCountryCode: 'US',
          },
        }),
        OPTIONS,
      ),
    )
    expect(xml).toContain(
      '<tribISSQN>3</tribISSQN><cPaisResult>US</cPaisResult>',
    )
  })

  it('places the service in the provider city when none is given', () => {
    const node = buildDps(
      input({ tomador: { name: 'Client', cpf: '52998224725' } }),
      OPTIONS,
    )
    const xml = serializeCanonical(node)
    expect(xml).toContain('<cLocPrestacao>3550308</cLocPrestacao>')
    expect(xml).toContain('<pTotTribSN>6.00</pTotTribSN>')
  })
})
