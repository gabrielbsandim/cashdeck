import { gunzipSync } from 'node:zlib'
import { beforeAll, describe, expect, it } from 'vitest'
import { ValidationError } from '@cashdeck/domain'
import type { InvoiceDraft, IssuerFiscalProfile } from '@cashdeck/application'
import { serializeCanonical } from '@/invoices/sefin/canonical-xml'
import {
  dpsInputFrom,
  layoutEnvironment,
  sefinIssuedAt,
  sefinPayload,
} from '@/invoices/sefin/dps-draft'
import { buildDps, signDps, toBrIsoDate } from '@/invoices/sefin/dps-xml'
import { readPkcs12, type ParsedCertificate } from '@/invoices/sefin/pkcs12'
import { buildCertificateFixture } from '../../../test/sefin/certificate-fixture'
import { verifyEnvelopedSignature } from '../../../test/sefin/enveloped-signature'
import { xmlText } from '../../../test/sefin/xml-tree'

const ISSUED_AT = new Date('2026-12-10T13:45:20.000Z')
const AT = { environment: 'restricted', issuedAt: ISSUED_AT } as const
const OPTIONS = { appVersion: 'cashdeck-1.0' }

const FISCAL: IssuerFiscalProfile = {
  cnpj: '11222333000181',
  municipalRegistration: '123456',
  cityCode: '3550308',
  cTribNac: '010101',
  taxRegime: 'SIMPLES_NACIONAL',
  simplesRatePercent: 6.5,
}

function draft(overrides: Partial<InvoiceDraft> = {}): InvoiceDraft {
  return {
    tenantId: 'tenant-1',
    entityId: 'entity-1',
    clientName: 'Example Client Ltda',
    clientTaxId: '11.444.777/0001-61',
    serviceCode: '1.01',
    description: 'Software development services',
    amountCents: 1_250_050,
    currency: 'BRL',
    brlAmountCents: null,
    export: false,
    issRatePercent: 2,
    dps: { series: '1', number: 42 },
    competence: '2026-11',
    clientCountry: 'BR',
    fiscal: FISCAL,
    ...overrides,
  }
}

function exportDraft(overrides: Partial<InvoiceDraft> = {}): InvoiceDraft {
  return draft({
    clientName: 'Example Inc',
    clientTaxId: 'NIF-123456789',
    amountCents: 100_000,
    currency: 'USD',
    brlAmountCents: 540_000,
    export: true,
    clientCountry: 'US',
    ...overrides,
  })
}

let cert: ParsedCertificate

beforeAll(() => {
  const fixture = buildCertificateFixture({
    commonName: 'EXAMPLE SERVICES LTDA:11222333000181',
  })
  cert = readPkcs12(fixture.pfxBase64, fixture.password)
})

describe('criterion 1: environment', () => {
  it('maps restricted to homologation', () => {
    const input = dpsInputFrom(draft(), { ...AT, environment: 'restricted' })
    expect(input.environment).toBe('homologation')
  })

  it('maps production to production', () => {
    const input = dpsInputFrom(draft(), { ...AT, environment: 'production' })
    expect(input.environment).toBe('production')
  })

  it('passes issuedAt through', () => {
    expect(dpsInputFrom(draft(), AT).issuedAt).toEqual(ISSUED_AT)
  })
})

describe('criterion 2: competence', () => {
  it('reads 2026-11 as the first of November in Sao Paulo', () => {
    const input = dpsInputFrom(draft({ competence: '2026-11' }), AT)
    expect(toBrIsoDate(input.competence)).toBe('2026-11-01')
  })

  it('reads January as 01 of the same year, not December of the year before', () => {
    const input = dpsInputFrom(draft({ competence: '2026-01' }), {
      environment: 'restricted',
      issuedAt: new Date('2026-01-20T15:00:00.000Z'),
    })
    expect(toBrIsoDate(input.competence)).toBe('2026-01-01')
  })
})

describe('criterion 3: a future competence', () => {
  it('throws ValidationError for a month after the issue month', () => {
    expect(() =>
      dpsInputFrom(draft({ competence: '2026-12' }), {
        environment: 'restricted',
        issuedAt: new Date('2026-11-15T15:00:00.000Z'),
      }),
    ).toThrow(ValidationError)
  })

  it('throws for a later year', () => {
    expect(() => dpsInputFrom(draft({ competence: '2027-01' }), AT)).toThrow(
      ValidationError,
    )
  })

  it('accepts the same month as issuedAt', () => {
    const input = dpsInputFrom(draft({ competence: '2026-12' }), AT)
    expect(toBrIsoDate(input.competence)).toBe('2026-12-01')
  })

  it('judges the month in Sao Paulo: 01:00 UTC on 1 December is still November there', () => {
    const issuedAt = new Date('2026-12-01T01:00:00.000Z')
    const at = { environment: 'restricted', issuedAt } as const
    expect(() => dpsInputFrom(draft({ competence: '2026-12' }), at)).toThrow(
      ValidationError,
    )
    const input = dpsInputFrom(draft({ competence: '2026-11' }), at)
    expect(toBrIsoDate(input.competence)).toBe('2026-11-01')
  })
})

describe('criterion 4: sefinIssuedAt', () => {
  it('is 60 seconds before now', () => {
    expect(sefinIssuedAt(new Date('2026-12-10T13:00:00.000Z'))).toEqual(
      new Date('2026-12-10T12:59:00.000Z'),
    )
  })

  it('stops at BRT midnight: 00:00:30 BRT gives 00:00:00 BRT', () => {
    expect(sefinIssuedAt(new Date('2026-12-10T03:00:30.000Z'))).toEqual(
      new Date('2026-12-10T03:00:00.000Z'),
    )
  })

  it('stops at BRT midnight at 00:00:59 BRT', () => {
    expect(sefinIssuedAt(new Date('2026-12-10T03:00:59.000Z'))).toEqual(
      new Date('2026-12-10T03:00:00.000Z'),
    )
  })

  it('gives exactly midnight at 00:01:00 BRT', () => {
    expect(sefinIssuedAt(new Date('2026-12-10T03:01:00.000Z'))).toEqual(
      new Date('2026-12-10T03:00:00.000Z'),
    )
  })

  it('does not clamp one second after 00:01:00 BRT', () => {
    expect(sefinIssuedAt(new Date('2026-12-10T03:01:01.000Z'))).toEqual(
      new Date('2026-12-10T03:00:01.000Z'),
    )
  })

  it('returns midnight itself at exactly 00:00:00 BRT', () => {
    expect(sefinIssuedAt(new Date('2026-12-10T03:00:00.000Z'))).toEqual(
      new Date('2026-12-10T03:00:00.000Z'),
    )
  })
})

describe('criterion 5: prestador', () => {
  it('takes cnpj, municipal registration and city from fiscal', () => {
    const { prestador } = dpsInputFrom(draft(), AT)
    expect(prestador.cnpj).toBe('11222333000181')
    expect(prestador.municipalRegistration).toBe('123456')
    expect(prestador.cityCode).toBe('3550308')
  })

  it.each([
    ['SIMPLES_NACIONAL', 3],
    ['MEI', 2],
    ['LUCRO_PRESUMIDO', 1],
    ['LUCRO_REAL', 1],
  ] as const)('maps %s to opSimpNac %i', (taxRegime, option) => {
    const input = dpsInputFrom(draft({ fiscal: { ...FISCAL, taxRegime } }), AT)
    expect(input.prestador.simplesOption).toBe(option)
  })

  it('always sends specialRegime 0', () => {
    expect(dpsInputFrom(draft(), AT).prestador.specialRegime).toBe(0)
  })

  it.each([6.5, 0, null])('passes simplesRatePercent %s through', rate => {
    const input = dpsInputFrom(
      draft({ fiscal: { ...FISCAL, simplesRatePercent: rate } }),
      AT,
    )
    expect(input.prestador.simplesRatePercent).toBe(rate)
  })
})

describe('criterion 6: series, number and service', () => {
  it('takes series and number from draft.dps', () => {
    const input = dpsInputFrom(
      draft({ dps: { series: '7', number: 1234 } }),
      AT,
    )
    expect(input.series).toBe('7')
    expect(input.number).toBe(1234)
  })

  it('takes cTribNac from fiscal, not from the draft service code', () => {
    const input = dpsInputFrom(draft({ serviceCode: '9.99' }), AT)
    expect(input.service.cTribNac).toBe('010101')
  })

  it('takes the description and the ISS rate from the draft', () => {
    const input = dpsInputFrom(
      draft({ description: 'Consulting', issRatePercent: 3.5 }),
      AT,
    )
    expect(input.service.description).toBe('Consulting')
    expect(input.issRatePercent).toBe(3.5)
  })

  it('keeps a null ISS rate null', () => {
    const input = dpsInputFrom(draft({ issRatePercent: null }), AT)
    expect(input.issRatePercent ?? null).toBeNull()
  })

  it('carries the client name as tomador name', () => {
    expect(dpsInputFrom(draft(), AT).tomador.name).toBe('Example Client Ltda')
  })
})

describe('criterion 7: tomador identification', () => {
  it('reads a formatted CNPJ stripped of . / -', () => {
    const { tomador } = dpsInputFrom(
      draft({ clientTaxId: '11.444.777/0001-61' }),
      AT,
    )
    expect(tomador.cnpj).toBe('11444777000161')
    expect(tomador.cpf ?? null).toBeNull()
  })

  it('keeps the letters of an alphanumeric CNPJ', () => {
    const { tomador } = dpsInputFrom(
      draft({ clientTaxId: '12.ABC.345/01DE-35' }),
      AT,
    )
    expect(tomador.cnpj).toBe('12ABC34501DE35')
    expect(tomador.cpf ?? null).toBeNull()
  })

  it('reads 11 digits as a CPF', () => {
    const { tomador } = dpsInputFrom(
      draft({ clientTaxId: '529.982.247-25' }),
      AT,
    )
    expect(tomador.cpf).toBe('52998224725')
    expect(tomador.cnpj ?? null).toBeNull()
  })

  it('uses the export NIF exactly as given', () => {
    const { tomador } = dpsInputFrom(
      exportDraft({ clientTaxId: 'AB-12/34.5' }),
      AT,
    )
    expect(tomador.nif).toBe('AB-12/34.5')
    expect(tomador.cnpj ?? null).toBeNull()
    expect(tomador.cpf ?? null).toBeNull()
  })

  it.each(['11.222.333/0001-82', '000.000.000-00', '123'])(
    'refuses %s, which is not a valid CPF or CNPJ',
    clientTaxId => {
      expect(() => dpsInputFrom(draft({ clientTaxId }), AT)).toThrow(
        ValidationError,
      )
    },
  )

  it('throws ValidationError for a domestic draft without clientTaxId', () => {
    expect(() => dpsInputFrom(draft({ clientTaxId: null }), AT)).toThrow(
      ValidationError,
    )
  })

  it('throws ValidationError for an export without clientTaxId', () => {
    expect(() => dpsInputFrom(exportDraft({ clientTaxId: null }), AT)).toThrow(
      ValidationError,
    )
  })

  it('names the missing id even when the number is also missing', () => {
    const broken = draft({ clientTaxId: null, dps: null })
    expect(() => dpsInputFrom(broken, AT)).toThrow(/client tax id/)
  })
})

describe('criterion 8: amounts', () => {
  it('uses amountCents for a BRL draft and sends no export block', () => {
    const input = dpsInputFrom(draft({ brlAmountCents: 1 }), AT)
    expect(input.amountCents).toBe(1_250_050)
    expect(input.export ?? null).toBeNull()
  })

  it('uses brlAmountCents for a foreign currency', () => {
    expect(dpsInputFrom(exportDraft(), AT).amountCents).toBe(540_000)
  })

  it('throws ValidationError when a foreign currency has no brlAmountCents', () => {
    expect(() =>
      dpsInputFrom(exportDraft({ brlAmountCents: null }), AT),
    ).toThrow(ValidationError)
  })

  it('throws when brlAmountCents is absent altogether', () => {
    const { brlAmountCents: _drop, ...rest } = exportDraft()
    expect(() => dpsInputFrom(rest, AT)).toThrow(ValidationError)
  })

  it('keeps one cent exact', () => {
    expect(dpsInputFrom(draft({ amountCents: 1 }), AT).amountCents).toBe(1)
  })
})

describe('criterion 9: export to a country without an address', () => {
  it('builds the export block from the draft currency and amount', () => {
    const input = dpsInputFrom(exportDraft(), AT)
    expect(input.export).toEqual({
      currencyCode: '220',
      amountForeignCents: 100_000,
      mode: 1,
      link: 0,
    })
    expect(input.resultCountryCode).toBe('US')
  })

  it('maps EUR to 978', () => {
    const input = dpsInputFrom(exportDraft({ currency: 'EUR' }), AT)
    expect(input.export?.currencyCode).toBe('978')
  })

  it('builds a DPS with tribISSQN 3, cPaisResult US and the provider city as place of service', () => {
    const xml = serializeCanonical(
      buildDps(dpsInputFrom(exportDraft(), AT), OPTIONS),
    )
    expect(xmlText(xml, 'tribISSQN')).toBe('3')
    expect(xmlText(xml, 'cPaisResult')).toBe('US')
    expect(xmlText(xml, 'cLocPrestacao')).toBe('3550308')
    expect(xml).not.toContain('cPaisPrestacao')
    expect(xmlText(xml, 'vServ')).toBe('5400.00')
    expect(xmlText(xml, 'vServMoeda')).toBe('1000.00')
    expect(xmlText(xml, 'NIF')).toBe('NIF-123456789')
  })

  it('leaves a domestic draft without resultCountryCode and with tribISSQN 1', () => {
    const input = dpsInputFrom(draft(), AT)
    expect(input.resultCountryCode ?? null).toBeNull()
    const xml = serializeCanonical(buildDps(input, OPTIONS))
    expect(xmlText(xml, 'tribISSQN')).toBe('1')
    expect(xmlText(xml, 'cPaisResult')).toBeNull()
  })
})

describe('criterion 10: refusals', () => {
  it('throws ValidationError without fiscal', () => {
    expect(() => dpsInputFrom(draft({ fiscal: null }), AT)).toThrow(
      ValidationError,
    )
    expect(() => dpsInputFrom(draft({ fiscal: undefined }), AT)).toThrow(
      ValidationError,
    )
  })

  it('throws ValidationError without dps', () => {
    expect(() => dpsInputFrom(draft({ dps: null }), AT)).toThrow(
      ValidationError,
    )
    expect(() => dpsInputFrom(draft({ dps: undefined }), AT)).toThrow(
      ValidationError,
    )
  })

  it('throws ValidationError for an export whose clientCountry is BR', () => {
    expect(() =>
      dpsInputFrom(exportDraft({ clientCountry: 'BR' }), AT),
    ).toThrow(ValidationError)
  })

  it('throws ValidationError for an export in an unmapped currency', () => {
    expect(() => dpsInputFrom(exportDraft({ currency: 'JPY' }), AT)).toThrow(
      ValidationError,
    )
  })
})

describe('criterion 11: sefinPayload', () => {
  it('is base64 of a gzip of the XML declaration plus the xml unchanged', () => {
    const xml =
      '<DPS xmlns="http://www.sped.fazenda.gov.br/nfse"><a>x</a></DPS>'
    const payload = sefinPayload(xml)
    expect(Object.keys(payload)).toEqual(['dpsXmlGZipB64'])
    expect(payload.dpsXmlGZipB64).toMatch(/^[A-Za-z0-9+/]+=*$/)
    const raw = gunzipSync(Buffer.from(payload.dpsXmlGZipB64, 'base64'))
    expect(raw.toString('utf8')).toBe(
      `<?xml version="1.0" encoding="UTF-8"?>${xml}`,
    )
  })

  it('keeps multibyte text byte for byte', () => {
    const xml = '<DPS><a>Prestação de serviços</a></DPS>'
    const raw = gunzipSync(
      Buffer.from(sefinPayload(xml).dpsXmlGZipB64, 'base64'),
    )
    expect(raw.toString('utf8').endsWith(xml)).toBe(true)
  })

  it('still verifies the signature of a signed DPS after the round trip', async () => {
    const input = dpsInputFrom(draft(), AT)
    const { xml } = await signDps(input, cert, OPTIONS)
    expect(verifyEnvelopedSignature(xml, 'infDPS')).toBe(true)
    const raw = gunzipSync(
      Buffer.from(sefinPayload(xml).dpsXmlGZipB64, 'base64'),
    ).toString('utf8')
    expect(raw.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true)
    expect(raw.endsWith(xml)).toBe(true)
    expect(verifyEnvelopedSignature(raw, 'infDPS')).toBe(true)
  })

  it('verifies for an export draft too', async () => {
    const { xml } = await signDps(
      dpsInputFrom(exportDraft(), AT),
      cert,
      OPTIONS,
    )
    const raw = gunzipSync(
      Buffer.from(sefinPayload(xml).dpsXmlGZipB64, 'base64'),
    ).toString('utf8')
    expect(verifyEnvelopedSignature(raw, 'infDPS')).toBe(true)
  })
})

describe('layoutEnvironment (criterion 15)', () => {
  it('maps production to production', () => {
    expect(layoutEnvironment('production')).toBe('production')
  })

  it('maps restricted to homologation', () => {
    expect(layoutEnvironment('restricted')).toBe('homologation')
  })
})
