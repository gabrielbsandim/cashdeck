import { createHash, createVerify, X509Certificate } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  serializeCanonical,
  type XmlNode,
} from '@/invoices/sefin/canonical-xml'
import { signElement } from '@/invoices/sefin/xml-dsig'
import {
  buildCertificateFixture,
  pfxParts,
  type CertificateFixture,
} from '../../../test/sefin/certificate-fixture'
import { verifyEnvelopedSignature } from '../../../test/sefin/enveloped-signature'
import { findNode } from '../../../test/sefin/xml-tree'

const NFSE = 'http://www.sped.fazenda.gov.br/nfse'
const DSIG = 'http://www.w3.org/2000/09/xmldsig#'
const ID = 'DPS355030821122233300018100001000000000000042'

let fixture: CertificateFixture
let keyPem: string
let certPem: string

beforeAll(() => {
  fixture = buildCertificateFixture({ commonName: 'EXAMPLE:11222333000181' })
  ;({ keyPem, certPem } = pfxParts(fixture))
})

function target(text = '42'): XmlNode {
  return {
    name: 'infDPS',
    xmlns: NFSE,
    attrs: { Id: ID },
    children: [{ name: 'nDPS', text }],
  }
}

function sign(algorithm: 'sha1' | 'sha256', node = target()) {
  return signElement({ node, id: ID, keyPem, certPem, algorithm })
}

function envelope(infDps: XmlNode, signature: XmlNode): string {
  const { xmlns: _drop, ...bare } = infDps
  return serializeCanonical(
    { name: 'DPS', children: [bare, signature] },
    { defaultNamespace: NFSE },
  )
}

describe('signElement', () => {
  it('builds a Signature in the XMLDSig namespace', async () => {
    const signature = await sign('sha256')
    expect(signature.name).toBe('Signature')
    expect(signature.xmlns).toBe(DSIG)
  })

  it('references the signed element by its Id', async () => {
    const signature = await sign('sha256')
    expect(findNode(signature, 'Reference')?.attrs?.URI).toBe(`#${ID}`)
  })

  it('digests the element as it will travel, canonical and with its namespace', async () => {
    const signature = await sign('sha256')
    const expected = createHash('sha256')
      .update(serializeCanonical(target()))
      .digest('base64')
    expect(findNode(signature, 'DigestValue')?.text).toBe(expected)
  })

  it('carries a SignatureValue that verifies over the canonical SignedInfo', async () => {
    const signature = await sign('sha256')
    const signedInfo = findNode(signature, 'SignedInfo') as XmlNode
    const verifier = createVerify('RSA-SHA256')
    verifier.update(serializeCanonical(signedInfo, { defaultNamespace: DSIG }))
    const value = findNode(signature, 'SignatureValue')?.text ?? ''
    const publicKey = new X509Certificate(certPem).publicKey
    expect(verifier.verify(publicKey, Buffer.from(value, 'base64'))).toBe(true)
  })

  it('embeds the signing certificate as X509Certificate in KeyInfo', async () => {
    const signature = await sign('sha256')
    const embedded = findNode(signature, 'X509Certificate')?.text ?? ''
    expect(embedded.replace(/\s+/g, '')).toBe(fixture.certificateBase64)
  })

  it('declares the enveloped-signature and C14N transforms, in that order', async () => {
    const signature = await sign('sha256')
    const transforms = findNode(signature, 'Transforms')?.children ?? []
    expect(
      transforms.map((t: XmlNode | null | undefined) => t?.attrs?.Algorithm),
    ).toEqual([
      'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
      'http://www.w3.org/TR/2001/REC-xml-c14n-20010315',
    ])
    expect(
      findNode(signature, 'CanonicalizationMethod')?.attrs?.Algorithm,
    ).toBe('http://www.w3.org/TR/2001/REC-xml-c14n-20010315')
  })

  it('uses the SHA-1 URIs for sha1', async () => {
    const signature = await sign('sha1')
    expect(findNode(signature, 'SignatureMethod')?.attrs?.Algorithm).toBe(
      'http://www.w3.org/2000/09/xmldsig#rsa-sha1',
    )
    expect(findNode(signature, 'DigestMethod')?.attrs?.Algorithm).toBe(
      'http://www.w3.org/2000/09/xmldsig#sha1',
    )
  })

  it('uses the SHA-256 URIs for sha256', async () => {
    const signature = await sign('sha256')
    expect(findNode(signature, 'SignatureMethod')?.attrs?.Algorithm).toBe(
      'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    )
    expect(findNode(signature, 'DigestMethod')?.attrs?.Algorithm).toBe(
      'http://www.w3.org/2001/04/xmlenc#sha256',
    )
  })

  it.each(['sha1', 'sha256'] as const)(
    'produces an enveloped signature an independent verifier accepts (%s)',
    async algorithm => {
      const signature = await sign(algorithm)
      expect(
        verifyEnvelopedSignature(envelope(target(), signature), 'infDPS'),
      ).toBe(true)
    },
  )

  it('is rejected by the verifier once the signed content changes by one byte', async () => {
    const signature = await sign('sha256')
    const xml = envelope(target(), signature)
    const tampered = xml.replace('<nDPS>42</nDPS>', '<nDPS>43</nDPS>')
    expect(tampered).not.toBe(xml)
    expect(verifyEnvelopedSignature(tampered, 'infDPS')).toBe(false)
  })

  it('is deterministic, so a retry signs the same bytes', async () => {
    const first = serializeCanonical(await sign('sha256'))
    const second = serializeCanonical(await sign('sha256'))
    expect(second).toBe(first)
  })

  it('rejects a key that is not a PEM without echoing it', async () => {
    const bogus =
      '-----BEGIN PRIVATE KEY-----\nsecret-key-material\n-----END PRIVATE KEY-----'
    const outcome = await signElement({
      node: target(),
      id: ID,
      keyPem: bogus,
      certPem,
      algorithm: 'sha256',
    }).then(
      () => null,
      (error: unknown) => error as Error,
    )
    expect(outcome).toBeInstanceOf(Error)
    expect(outcome?.message).not.toContain('secret-key-material')
  })
})
