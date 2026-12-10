import { createSign, createVerify } from 'node:crypto'
import forge from 'node-forge'
import { beforeAll, describe, expect, it } from 'vitest'
import { ValidationError } from '@cashdeck/domain'
import { readPkcs12 } from '@/invoices/sefin/pkcs12'
import {
  buildCertificateFixture,
  type CertificateFixture,
} from '../../../test/sefin/certificate-fixture'

const COMMON_NAME = 'EXAMPLE SERVICES LTDA:11222333000181'
const NOT_AFTER = new Date('2027-03-15T12:00:00.000Z')

let fixture: CertificateFixture

beforeAll(() => {
  fixture = buildCertificateFixture({
    commonName: COMMON_NAME,
    password: 'correct-horse-7731',
    notAfter: NOT_AFTER,
  })
})

function failureOf(base64: string, password: string): unknown {
  try {
    readPkcs12(base64, password)
  } catch (error) {
    return error
  }
  return null
}

describe('readPkcs12', () => {
  it('returns the CNPJ and the expiry of the certificate', () => {
    const parsed = readPkcs12(fixture.pfxBase64, fixture.password)
    expect(parsed.cnpj).toBe('11222333000181')
    expect(parsed.validUntil.toISOString()).toBe(NOT_AFTER.toISOString())
  })

  it('returns the subject, the PEMs and the DER certificate in base64', () => {
    const parsed = readPkcs12(fixture.pfxBase64, fixture.password)
    expect(parsed.subject).toContain('EXAMPLE SERVICES LTDA')
    expect(parsed.certificateBase64).toBe(fixture.certificateBase64)
    expect(parsed.certPem).toContain('BEGIN CERTIFICATE')
    expect(parsed.keyPem).toMatch(/BEGIN (RSA )?PRIVATE KEY/)
  })

  it('returns a key that signs for the certificate it returned', () => {
    const parsed = readPkcs12(fixture.pfxBase64, fixture.password)
    const signer = createSign('RSA-SHA256')
    signer.update('payload')
    const signature = signer.sign(parsed.keyPem)

    const certificate = forge.pki.certificateFromPem(parsed.certPem)
    const verifier = createVerify('RSA-SHA256')
    verifier.update('payload')
    expect(
      verifier.verify(
        forge.pki.publicKeyToPem(certificate.publicKey),
        signature,
      ),
    ).toBe(true)
  })

  it('picks the leaf out of a chain by its key pair, not by position', () => {
    const chained = buildCertificateFixture({
      commonName: COMMON_NAME,
      withChain: true,
    })
    const parsed = readPkcs12(chained.pfxBase64, chained.password)
    expect(parsed.certificateBase64).toBe(chained.certificateBase64)
    expect(parsed.subject).toContain('EXAMPLE SERVICES LTDA')
  })

  it('reads no CNPJ from a common name that is not shaped like an e-CNPJ', () => {
    const plain = buildCertificateFixture({ commonName: 'SOMEONE' })
    expect(readPkcs12(plain.pfxBase64, plain.password).cnpj).toBeNull()
  })

  it('reads no CNPJ from a suffix of the wrong length', () => {
    const short = buildCertificateFixture({ commonName: 'COMPANY:1122233' })
    expect(readPkcs12(short.pfxBase64, short.password).cnpj).toBeNull()
  })
})

describe('readPkcs12 error path', () => {
  it('throws ValidationError for a wrong password, naming no secret', () => {
    const wrong = 'wrong-password-9a8b'
    const error = failureOf(fixture.pfxBase64, wrong)
    expect(error).toBeInstanceOf(ValidationError)
    const message = (error as ValidationError).message
    expect(message).not.toContain(wrong)
    expect(message).not.toContain(fixture.password)
    expect(message).not.toContain(fixture.pfxBase64.slice(0, 40))
  })

  it('throws ValidationError for a file that is not a PKCS#12 at all', () => {
    const garbage = Buffer.from('not a certificate, hidden-marker').toString(
      'base64',
    )
    const error = failureOf(garbage, 'pw-hidden-4417')
    expect(error).toBeInstanceOf(ValidationError)
    const message = (error as ValidationError).message
    expect(message).not.toContain('pw-hidden-4417')
    expect(message).not.toContain(garbage)
    expect(message).not.toContain('hidden-marker')
  })

  it('throws ValidationError for input that is not base64', () => {
    expect(failureOf('%%% not base64 %%%', 'pw')).toBeInstanceOf(
      ValidationError,
    )
  })

  it('throws ValidationError for an empty input', () => {
    expect(failureOf('', 'pw')).toBeInstanceOf(ValidationError)
  })

  it('throws ValidationError for a PKCS#12 with no private key', () => {
    const keyless = buildCertificateFixture({
      commonName: COMMON_NAME,
      withoutKey: true,
    })
    const error = failureOf(keyless.pfxBase64, keyless.password)
    expect(error).toBeInstanceOf(ValidationError)
    expect((error as ValidationError).message).not.toContain(keyless.password)
  })

  it('carries no secret on the error cause either', () => {
    const wrong = 'wrong-password-5c5c'
    const error = failureOf(fixture.pfxBase64, wrong) as Error
    expect(String(error.cause ?? '')).not.toContain(wrong)
    expect(String(error.cause ?? '')).not.toContain(fixture.password)
  })
})

describe('readPkcs12 CNPJ with letters (criterion 15)', () => {
  it('reads a CNPJ that carries letters out of the common name', () => {
    const lettered = buildCertificateFixture({
      commonName: 'EXAMPLE SERVICES LTDA:12ABC34501DE35',
    })
    const parsed = readPkcs12(lettered.pfxBase64, lettered.password)
    expect(parsed.cnpj).toBe('12ABC34501DE35')
  })

  it('still reads a numeric CNPJ', () => {
    expect(readPkcs12(fixture.pfxBase64, fixture.password).cnpj).toBe(
      '11222333000181',
    )
  })
})
