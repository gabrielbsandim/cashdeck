import { beforeAll, describe, expect, it } from 'vitest'
import { ValidationError } from '@cashdeck/domain'
import { serializeCanonical } from '@/invoices/sefin/canonical-xml'
import {
  buildCancellationEvent,
  EVENT_VERSION,
  signCancellationEvent,
} from '@/invoices/sefin/evento-xml'
import { readPkcs12, type ParsedCertificate } from '@/invoices/sefin/pkcs12'
import { buildCertificateFixture } from '../../../test/sefin/certificate-fixture'
import { verifyEnvelopedSignature } from '../../../test/sefin/enveloped-signature'
import { validateEventAgainstXsd } from '../../../test/sefin/xsd-validator'
import { textOf, xmlText } from '../../../test/sefin/xml-tree'

const ACCESS_KEY = '35262911222333000181000000000000000000000000000001'
const REASON = 'Issued with the wrong amount'

let cert: ParsedCertificate

beforeAll(() => {
  const fixture = buildCertificateFixture({
    commonName: 'EXAMPLE SERVICES LTDA:11222333000181',
  })
  cert = readPkcs12(fixture.pfxBase64, fixture.password)
})

function input(
  overrides: Partial<Parameters<typeof signCancellationEvent>[0]> = {},
) {
  return {
    accessKey: ACCESS_KEY,
    cnpj: '11222333000181',
    reason: REASON,
    environment: 'homologation' as const,
    at: new Date('2026-12-10T13:45:20.000Z'),
    appVersion: 'cashdeck-1.0',
    ...overrides,
  }
}

describe('cancellation event layout 1.02 (acceptance 4)', () => {
  it('exports EVENT_VERSION 1.02', () => {
    expect(EVENT_VERSION).toBe('1.02')
  })

  it.each(['homologation', 'production'] as const)(
    'passes pedRegEvento_v1.02.xsd in %s',
    async environment => {
      const { xml } = await signCancellationEvent(input({ environment }), cert)
      expect(await validateEventAgainstXsd(xml)).toEqual([])
    },
  )

  it('is not vacuous: the validator rejects the event without xMotivo', async () => {
    const { xml } = await signCancellationEvent(input(), cert)
    const broken = xml.replace(/<xMotivo>[^<]*<\/xMotivo>/, '')
    expect(broken).not.toBe(xml)
    expect((await validateEventAgainstXsd(broken)).length).toBeGreaterThan(0)
  })
})

describe('cancellation event structure (acceptance 6)', () => {
  it('builds the Id as PRE + the 50 digit access key + 101101, 59 characters', async () => {
    const { id, xml } = await signCancellationEvent(input(), cert)
    expect(id).toBe(`PRE${ACCESS_KEY}101101`)
    expect(id).toMatch(/^PRE[0-9]{56}$/)
    expect(id).toHaveLength(59)
    expect(xml).toContain(`<infPedReg Id="${id}"`)
  })

  it('wraps the request in a versioned pedRegEvento in the national namespace', async () => {
    const { xml } = await signCancellationEvent(input(), cert)
    expect(xml).toMatch(
      /<pedRegEvento xmlns="http:\/\/www\.sped\.fazenda\.gov\.br\/nfse" versao="1\.02">/,
    )
  })

  it('names the nota, the author and the reason', async () => {
    const { xml } = await signCancellationEvent(input(), cert)
    expect(xmlText(xml, 'chNFSe')).toBe(ACCESS_KEY)
    expect(xmlText(xml, 'CNPJAutor')).toBe('11222333000181')
    expect(xmlText(xml, 'xMotivo')).toBe(REASON)
    expect(xmlText(xml, 'xDesc')).toBe('Cancelamento de NFS-e')
    expect(xml).toContain('<e101101>')
  })

  it('keeps the element order the request layout fixes', () => {
    const xml = serializeCanonical(buildCancellationEvent(input()))
    const body = /<infPedReg[^>]*>([\s\S]*)<\/infPedReg>/.exec(xml)?.[1] ?? ''
    const top = [...body.matchAll(/<([A-Za-z0-9]+)(?:\s[^>]*)?>/g)].map(
      m => m[1],
    )
    expect(top).toEqual([
      'tpAmb',
      'verAplic',
      'dhEvento',
      'CNPJAutor',
      'chNFSe',
      'e101101',
      'xDesc',
      'cMotivo',
      'xMotivo',
    ])
  })

  it('sends 2 in homologation and 1 in production', async () => {
    const home = await signCancellationEvent(input(), cert)
    const prod = await signCancellationEvent(
      input({ environment: 'production' }),
      cert,
    )
    expect(xmlText(home.xml, 'tpAmb')).toBe('2')
    expect(xmlText(prod.xml, 'tpAmb')).toBe('1')
  })

  it('stamps dhEvento in the Sao Paulo wall clock and names the software', async () => {
    const { xml } = await signCancellationEvent(input(), cert)
    expect(xmlText(xml, 'dhEvento')).toBe('2026-12-10T10:45:20-03:00')
    expect(xmlText(xml, 'verAplic')).toBe('cashdeck-1.0')
  })

  it('keeps a late-evening cancellation on the day it happened in Brazil', async () => {
    const { xml } = await signCancellationEvent(
      input({ at: new Date('2026-12-11T02:30:00.000Z') }),
      cert,
    )
    expect(xmlText(xml, 'dhEvento')).toBe('2026-12-10T23:30:00-03:00')
  })

  it('exposes the same tree through buildCancellationEvent', () => {
    const node = buildCancellationEvent(input())
    expect(textOf(node, 'chNFSe')).toBe(ACCESS_KEY)
  })
})

describe('cancellation event signature', () => {
  it('verifies against the embedded certificate', async () => {
    const { xml } = await signCancellationEvent(input(), cert)
    expect(xml).toContain(cert.certificateBase64)
    expect(verifyEnvelopedSignature(xml, 'infPedReg')).toBe(true)
  })

  it('fails after one byte of the reason changes', async () => {
    const { xml } = await signCancellationEvent(input(), cert)
    const tampered = xml.replace(REASON, 'Issued with the wrong amounT')
    expect(tampered).not.toBe(xml)
    expect(verifyEnvelopedSignature(tampered, 'infPedReg')).toBe(false)
  })

  it('escapes XML special characters in the reason and still verifies', async () => {
    const { xml } = await signCancellationEvent(
      input({ reason: 'Wrong amount & <date> on the nota' }),
      cert,
    )
    expect(xml).toContain('Wrong amount &amp; &lt;date&gt; on the nota')
    expect(verifyEnvelopedSignature(xml, 'infPedReg')).toBe(true)
  })

  it('signs the same input to the same bytes', async () => {
    const first = await signCancellationEvent(input(), cert)
    const second = await signCancellationEvent(input(), cert)
    expect(second.xml).toBe(first.xml)
  })
})

describe('cancellation reason length, 15 to 255 characters', () => {
  it('rejects a 14 character reason with a ValidationError', async () => {
    const reason = 'a'.repeat(14)
    expect(() => buildCancellationEvent(input({ reason }))).toThrow(
      ValidationError,
    )
    await expect(
      signCancellationEvent(input({ reason }), cert),
    ).rejects.toBeInstanceOf(ValidationError)
  })

  it('accepts exactly 15 characters', async () => {
    const { xml } = await signCancellationEvent(
      input({ reason: 'a'.repeat(15) }),
      cert,
    )
    expect(xmlText(xml, 'xMotivo')).toBe('a'.repeat(15))
  })

  it('accepts exactly 255 characters', async () => {
    const { xml } = await signCancellationEvent(
      input({ reason: 'b'.repeat(255) }),
      cert,
    )
    expect(xmlText(xml, 'xMotivo')).toBe('b'.repeat(255))
  })

  it('rejects 256 characters with a ValidationError', async () => {
    const reason = 'c'.repeat(256)
    expect(() => buildCancellationEvent(input({ reason }))).toThrow(
      ValidationError,
    )
    await expect(
      signCancellationEvent(input({ reason }), cert),
    ).rejects.toBeInstanceOf(ValidationError)
  })

  it('rejects an empty reason', () => {
    expect(() => buildCancellationEvent(input({ reason: '' }))).toThrow(
      ValidationError,
    )
  })
})

describe('CNPJAutor with letters (criterion 15)', () => {
  it('keeps the letters of the CNPJ', () => {
    const xml = serializeCanonical(
      buildCancellationEvent(input({ cnpj: '12ABC34501DE35' })),
    )
    expect(xmlText(xml, 'CNPJAutor')).toBe('12ABC34501DE35')
  })

  it('takes only the mask off a CNPJ with letters', () => {
    const xml = serializeCanonical(
      buildCancellationEvent(input({ cnpj: '12.ABC.345/01DE-35' })),
    )
    expect(xmlText(xml, 'CNPJAutor')).toBe('12ABC34501DE35')
  })

  it('still unmasks a numeric CNPJ', () => {
    const xml = serializeCanonical(
      buildCancellationEvent(input({ cnpj: '11.222.333/0001-81' })),
    )
    expect(xmlText(xml, 'CNPJAutor')).toBe('11222333000181')
  })
})
