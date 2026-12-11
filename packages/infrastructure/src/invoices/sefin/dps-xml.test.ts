import { beforeAll, describe, expect, it } from 'vitest'
import { serializeCanonical } from '@/invoices/sefin/canonical-xml'
import {
  buildDps,
  DPS_VERSION,
  dpsIdFor,
  signDps,
  type DpsInput,
} from '@/invoices/sefin/dps-xml'
import { readPkcs12, type ParsedCertificate } from '@/invoices/sefin/pkcs12'
import { buildCertificateFixture } from '../../../test/sefin/certificate-fixture'
import { verifyEnvelopedSignature } from '../../../test/sefin/enveloped-signature'
import { validateDpsAgainstXsd } from '../../../test/sefin/xsd-validator'
import { xmlText } from '../../../test/sefin/xml-tree'

const OPTIONS = { appVersion: 'cashdeck-1.0' }
const EXPECTED_ID = 'DPS355030821122233300018100001000000000000042'

let cert: ParsedCertificate

beforeAll(() => {
  const fixture = buildCertificateFixture({
    commonName: 'EXAMPLE SERVICES LTDA:11222333000181',
  })
  cert = readPkcs12(fixture.pfxBase64, fixture.password)
})

function domestic(overrides: Partial<DpsInput> = {}): DpsInput {
  return {
    environment: 'homologation',
    issuedAt: new Date('2026-12-10T13:45:20.000Z'),
    competence: new Date('2026-12-01T03:00:00.000Z'),
    series: '1',
    number: 42,
    prestador: {
      cnpj: '11222333000181',
      municipalRegistration: '123456',
      cityCode: '3550308',
      simplesOption: 3,
      specialRegime: 0,
    },
    tomador: {
      name: 'Example Client Ltda',
      cnpj: '11444777000161',
      address: {
        cityCode: '3550308',
        zip: '01310100',
        street: 'Rua Exemplo',
        number: '100',
        district: 'Centro',
      },
    },
    service: {
      cTribNac: '010101',
      description: 'Software development services',
      placeOfServiceCityCode: '3550308',
    },
    amountCents: 1_250_050,
    issRatePercent: 2,
    ...overrides,
  }
}

// The XSD also requires a state and a district on a foreign address, which
// the original sketch omitted; mode and link carry the comExt codes.
function exported(overrides: Partial<DpsInput> = {}): DpsInput {
  return domestic({
    tomador: {
      name: 'Example Inc',
      nif: 'NIF-123456789',
      address: {
        countryCode: 'US',
        city: 'Springfield',
        state: 'Illinois',
        postalCode: '62701',
        street: 'Main Street',
        number: '1',
        district: 'Downtown',
      },
    },
    service: {
      cTribNac: '010101',
      nbs: '115022000',
      description: 'Software development services for a foreign client',
      placeOfServiceCityCode: '3550308',
    },
    amountCents: 540_000,
    export: {
      currencyCode: '220',
      amountForeignCents: 100_000,
      mode: 1,
      link: 0,
    },
    ...overrides,
  })
}

describe('DPS layout version 1.02', () => {
  it.each([
    ['domestic', () => domestic()],
    ['export', () => exported()],
  ])('stamps versao 1.02 on the %s DPS root', async (_name, make) => {
    const { xml } = await signDps(make(), cert, OPTIONS)
    expect(xml).toMatch(/<DPS [^>]*versao="1\.02"/)
    expect(xml).not.toContain('versao="1.01"')
  })

  it('exports DPS_VERSION 1.02', () => {
    expect(DPS_VERSION).toBe('1.02')
  })
})

describe('indDest position (acceptance 2)', () => {
  it('sits immediately after </toma> on a domestic DPS', async () => {
    const { xml } = await signDps(domestic(), cert, OPTIONS)
    expect(xml).toContain('</toma><indDest>0</indDest>')
  })

  it('sits immediately after </toma> with a NIF tomador and a foreign address', async () => {
    const { xml } = await signDps(exported(), cert, OPTIONS)
    expect(xml).toContain('<NIF>NIF-123456789</NIF>')
    expect(xml).toContain('</toma><indDest>0</indDest>')
  })

  it('appears once, before the service group', async () => {
    const { xml } = await signDps(exported(), cert, OPTIONS)
    expect(xml.match(/<indDest>/g)).toHaveLength(1)
    expect(xml.indexOf('<indDest>')).toBeLessThan(xml.indexOf('<serv>'))
  })
})

describe('signed domestic DPS (acceptance 1)', () => {
  it.each(['homologation', 'production'] as const)(
    'passes DPS_v1.02.xsd in %s',
    async environment => {
      const { xml } = await signDps(domestic({ environment }), cert, OPTIONS)
      expect(await validateDpsAgainstXsd(xml)).toEqual([])
    },
  )

  it('is not vacuous: the validator rejects the same DPS without tpAmb', async () => {
    const { xml } = await signDps(domestic(), cert, OPTIONS)
    const broken = xml.replace(/<tpAmb>\d<\/tpAmb>/, '')
    expect(broken).not.toBe(xml)
    expect((await validateDpsAgainstXsd(broken)).length).toBeGreaterThan(0)
  })

  it('passes with a CPF tomador, no tomador address and no municipal registration', async () => {
    const input = domestic({
      prestador: {
        cnpj: '11222333000181',
        cityCode: '3550308',
        simplesOption: 1,
        specialRegime: 0,
      },
      tomador: { name: 'Example Person', cpf: '52998224725' },
    })
    const { xml } = await signDps(input, cert, OPTIONS)
    expect(await validateDpsAgainstXsd(xml)).toEqual([])
  })

  it('passes with the service performed in a foreign country', async () => {
    const input = domestic({
      service: {
        cTribNac: '010101',
        description: 'Remote support delivered abroad',
        placeOfServiceCountryCode: 'US',
      },
    })
    const { xml } = await signDps(input, cert, OPTIONS)
    expect(await validateDpsAgainstXsd(xml)).toEqual([])
  })

  it('declares the tomador as a CNPJ and carries the amount with two decimals', async () => {
    const { xml } = await signDps(domestic(), cert, OPTIONS)
    expect(xmlText(xml, 'CNPJ')).toBe('11222333000181')
    expect(xml).toContain('<toma><CNPJ>11444777000161</CNPJ>')
    expect(xmlText(xml, 'vServ')).toBe('12500.50')
  })

  it('emits dhEmi and dCompet in the Sao Paulo wall clock', async () => {
    const { xml } = await signDps(domestic(), cert, OPTIONS)
    expect(xmlText(xml, 'dhEmi')).toBe('2026-12-10T10:45:20-03:00')
    expect(xmlText(xml, 'dCompet')).toBe('2026-12-01')
  })

  it('names the emitting software in verAplic and sends 2 in homologation, 1 in production', async () => {
    const home = await signDps(domestic(), cert, OPTIONS)
    const prod = await signDps(
      domestic({ environment: 'production' }),
      cert,
      OPTIONS,
    )
    expect(xmlText(home.xml, 'verAplic')).toBe('cashdeck-1.0')
    expect(xmlText(home.xml, 'tpAmb')).toBe('2')
    expect(xmlText(prod.xml, 'tpAmb')).toBe('1')
  })

  it('keeps only the NT 009 layout whatever the issue date', async () => {
    const early = domestic({
      environment: 'production',
      issuedAt: new Date('2026-03-10T13:45:20.000Z'),
    })
    const { xml } = await signDps(early, cert, OPTIONS)
    expect(xml).toContain('<finNFSe>0</finNFSe>')
    expect(await validateDpsAgainstXsd(xml)).toEqual([])
  })

  it('escapes XML special characters in free text and still validates and verifies', async () => {
    const input = domestic({
      service: {
        cTribNac: '010101',
        description: 'Design & build <module> "A" > B',
        placeOfServiceCityCode: '3550308',
      },
    })
    const { xml } = await signDps(input, cert, OPTIONS)
    expect(xml).toContain('Design &amp; build &lt;module&gt; "A" &gt; B')
    expect(await validateDpsAgainstXsd(xml)).toEqual([])
    expect(verifyEnvelopedSignature(xml, 'infDPS')).toBe(true)
  })
})

describe('amounts from integer cents', () => {
  it.each([
    [1, '0.01'],
    [5, '0.05'],
    [100, '1.00'],
    [1_250_050, '12500.50'],
    [123_456_789_012, '1234567890.12'],
  ])('formats %i cents as %s', (cents, expected) => {
    const xml = serializeCanonical(
      buildDps(domestic({ amountCents: cents }), OPTIONS),
    )
    expect(xmlText(xml, 'vServ')).toBe(expected)
  })
})

describe('signed export DPS (acceptance 2)', () => {
  it('passes DPS_v1.02.xsd with a NIF tomador, a foreign address and comExt', async () => {
    const { xml } = await signDps(exported(), cert, OPTIONS)
    expect(await validateDpsAgainstXsd(xml)).toEqual([])
  })

  it('carries tpMoeda 220 and vFatura from integer cents', async () => {
    const { xml } = await signDps(exported(), cert, OPTIONS)
    expect(xmlText(xml, 'tpMoeda')).toBe('220')
    expect(xmlText(xml, 'vFatura')).toBe('1000.00')
    expect(xmlText(xml, 'vServ')).toBe('5400.00')
  })

  it('emits no vServMoeda element anywhere in the export DPS', async () => {
    const { xml } = await signDps(exported(), cert, OPTIONS)
    expect(xml).not.toContain('vServMoeda')
  })

  it('writes the comExt block in the order the XSD sequence fixes', async () => {
    const { xml } = await signDps(exported(), cert, OPTIONS)
    const block = /<comExt>([\s\S]*?)<\/comExt>/.exec(xml)?.[1] ?? ''
    const tags = [...block.matchAll(/<([A-Za-z]+)>/g)].map(m => m[1])
    expect(tags).toEqual([
      'mdPrestacao',
      'vincPrest',
      'tpMoeda',
      'vFatura',
      'mecAFComexP',
      'mecAFComexT',
      'movTempBens',
      'mdic',
    ])
  })

  it('places comExt inside serv, after cServ', async () => {
    const { xml } = await signDps(exported(), cert, OPTIONS)
    expect(xml.indexOf('</cServ>')).toBeGreaterThan(-1)
    expect(xml.indexOf('<comExt>')).toBeGreaterThan(xml.indexOf('</cServ>'))
    expect(xml.indexOf('</comExt>')).toBeLessThan(xml.indexOf('</serv>'))
  })

  it('sends the foreign address as endExt and the NIF as the tomador id', async () => {
    const { xml } = await signDps(exported(), cert, OPTIONS)
    expect(xmlText(xml, 'NIF')).toBe('NIF-123456789')
    expect(xmlText(xml, 'cPais')).toBe('US')
    expect(xmlText(xml, 'cEndPost')).toBe('62701')
    expect(xmlText(xml, 'xCidade')).toBe('Springfield')
    expect(xml).not.toContain('<endNac>')
  })

  it('passes with a tomador that declares why it has no NIF', async () => {
    const input = exported()
    const { xml } = await signDps(
      {
        ...input,
        tomador: { ...input.tomador, nif: undefined, noNifReason: 1 },
      },
      cert,
      OPTIONS,
    )
    expect(await validateDpsAgainstXsd(xml)).toEqual([])
  })

  it('a domestic DPS carries no comExt', async () => {
    const { xml } = await signDps(domestic(), cert, OPTIONS)
    expect(xml).not.toContain('<comExt>')
  })

  it('is not vacuous: the validator rejects the export DPS without tpMoeda', async () => {
    const { xml } = await signDps(exported(), cert, OPTIONS)
    const broken = xml.replace(/<tpMoeda>\d+<\/tpMoeda>/, '')
    expect(broken).not.toBe(xml)
    expect((await validateDpsAgainstXsd(broken)).length).toBeGreaterThan(0)
  })

  it('classifies the ISSQN as service export (tribISSQN 3) with the result country', async () => {
    const { xml } = await signDps(exported(), cert, OPTIONS)
    expect(xmlText(xml, 'tribISSQN')).toBe('3')
    expect(xmlText(xml, 'cPaisResult')).toBe('US')
  })
})

describe('DPS signature (acceptance 3)', () => {
  it('verifies against the embedded certificate', async () => {
    const { xml } = await signDps(domestic(), cert, OPTIONS)
    expect(xml).toContain(cert.certificateBase64)
    expect(verifyEnvelopedSignature(xml, 'infDPS')).toBe(true)
  })

  it('verifies for the export DPS too', async () => {
    const { xml } = await signDps(exported(), cert, OPTIONS)
    expect(verifyEnvelopedSignature(xml, 'infDPS')).toBe(true)
  })

  it('fails after one byte of infDPS changes', async () => {
    const { xml } = await signDps(domestic(), cert, OPTIONS)
    const tampered = xml.replace('<nDPS>42</nDPS>', '<nDPS>43</nDPS>')
    expect(tampered).not.toBe(xml)
    expect(verifyEnvelopedSignature(tampered, 'infDPS')).toBe(false)
  })

  it('fails when the amount is edited after signing', async () => {
    const { xml } = await signDps(domestic(), cert, OPTIONS)
    const tampered = xml.replace(
      '<vServ>12500.50</vServ>',
      '<vServ>12500.51</vServ>',
    )
    expect(tampered).not.toBe(xml)
    expect(verifyEnvelopedSignature(tampered, 'infDPS')).toBe(false)
  })

  it('references the DPS id and returns the same id', async () => {
    const { id, xml } = await signDps(domestic(), cert, OPTIONS)
    expect(id).toBe(EXPECTED_ID)
    expect(xml).toContain(`<infDPS Id="${id}"`)
    expect(xml).toContain(`URI="#${id}"`)
  })

  it('signs the same input to the same bytes', async () => {
    const first = await signDps(domestic(), cert, OPTIONS)
    const second = await signDps(domestic(), cert, OPTIONS)
    expect(second.xml).toBe(first.xml)
  })
})

describe('dpsIdFor (acceptance 4)', () => {
  it('is 45 characters: DPS + IBGE 7 + type 1 + CNPJ 14 + series 5 + number 15', () => {
    const id = dpsIdFor(domestic())
    expect(id).toHaveLength(45)
    expect(id).toBe(EXPECTED_ID)
  })

  it('is deterministic for the same input', () => {
    expect(dpsIdFor(domestic())).toBe(dpsIdFor(domestic()))
  })

  it('differs between number 1 and number 2', () => {
    const one = dpsIdFor(domestic({ number: 1 }))
    const two = dpsIdFor(domestic({ number: 2 }))
    expect(one).not.toBe(two)
    expect(one.endsWith('000000000000001')).toBe(true)
    expect(two.endsWith('000000000000002')).toBe(true)
  })

  it('pads a city code that lost its leading zero', () => {
    const id = dpsIdFor(
      domestic({
        prestador: { ...domestic().prestador, cityCode: '110020' },
      }),
    )
    expect(id.slice(3, 10)).toBe('0110020')
  })

  it('pads the series to five digits', () => {
    expect(dpsIdFor(domestic({ series: '12' })).slice(25, 30)).toBe('00012')
  })

  it('keeps the letters of an alphanumeric prestador CNPJ in the Id and in prest', async () => {
    const input = domestic({
      prestador: { ...domestic().prestador, cnpj: '12.ABC.345/01DE-35' },
    })
    expect(dpsIdFor(input).slice(11, 25)).toBe('12ABC34501DE35')
    const { xml } = await signDps(input, cert, OPTIONS)
    expect(xml).toContain('<prest><CNPJ>12ABC34501DE35</CNPJ>')
    expect(await validateDpsAgainstXsd(xml)).toEqual([])
  })

  it('equals the Id attribute that buildDps writes on infDPS', () => {
    const xml = serializeCanonical(buildDps(domestic(), OPTIONS))
    expect(xml).toContain(`Id="${dpsIdFor(domestic())}"`)
  })
})

describe('resultCountryCode', () => {
  const abroad = {
    currencyCode: '220',
    amountForeignCents: 100_000,
    mode: 1,
    link: 0,
  }

  it('sets cPaisResult and tribISSQN 3 while the place of service stays the provider city', () => {
    const input = domestic({
      export: abroad,
      resultCountryCode: 'US',
      service: {
        cTribNac: '010101',
        description: 'Software development services',
      },
    })
    const xml = serializeCanonical(buildDps(input, OPTIONS))
    expect(xmlText(xml, 'tribISSQN')).toBe('3')
    expect(xmlText(xml, 'cPaisResult')).toBe('US')
    expect(xmlText(xml, 'cLocPrestacao')).toBe('3550308')
    expect(xml).not.toContain('cPaisPrestacao')
  })

  it('wins over placeOfServiceCountryCode without moving the place of service', () => {
    const input = domestic({
      export: abroad,
      resultCountryCode: 'US',
      service: {
        cTribNac: '010101',
        description: 'Remote support',
        placeOfServiceCountryCode: 'DE',
      },
    })
    const xml = serializeCanonical(buildDps(input, OPTIONS))
    expect(xmlText(xml, 'cPaisResult')).toBe('US')
    expect(xmlText(xml, 'cPaisPrestacao')).toBe('DE')
  })
})
