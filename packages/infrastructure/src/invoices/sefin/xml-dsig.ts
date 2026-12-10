import { createHash, createSign } from 'node:crypto'
import {
  serializeCanonical,
  type XmlNode,
} from '@/invoices/sefin/canonical-xml'

export type SignatureAlgorithm = 'sha1' | 'sha256'

export const XMLDSIG_NAMESPACE = 'http://www.w3.org/2000/09/xmldsig#'

const C14N = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315'
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature'

const DIGEST_URIS: Record<SignatureAlgorithm, string> = {
  sha1: 'http://www.w3.org/2000/09/xmldsig#sha1',
  sha256: 'http://www.w3.org/2001/04/xmlenc#sha256',
}

const SIGNATURE_URIS: Record<SignatureAlgorithm, string> = {
  sha1: 'http://www.w3.org/2000/09/xmldsig#rsa-sha1',
  sha256: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
}

export type SignElementInput = {
  // Carries its own xmlns: C14N renders the namespace in scope on the signed apex.
  node: XmlNode
  id: string
  keyPem: string
  certPem: string
  algorithm: SignatureAlgorithm
}

// Enveloped XMLDSig as the Sefin Nacional requires: the Signature is a sibling
// of the signed element and references it by Id.
export async function signElement({
  node,
  id,
  keyPem,
  certPem,
  algorithm,
}: SignElementInput): Promise<XmlNode> {
  const digestValue = createHash(algorithm)
    .update(Buffer.from(serializeCanonical(node), 'utf8'))
    .digest('base64')
  const signedInfo = buildSignedInfo(id, digestValue, algorithm)
  const canonicalSignedInfo = serializeCanonical(signedInfo, {
    defaultNamespace: XMLDSIG_NAMESPACE,
  })
  return {
    name: 'Signature',
    xmlns: XMLDSIG_NAMESPACE,
    children: [
      signedInfo,
      {
        name: 'SignatureValue',
        text: rsaSign(canonicalSignedInfo, keyPem, algorithm),
      },
      {
        name: 'KeyInfo',
        children: [
          {
            name: 'X509Data',
            children: [{ name: 'X509Certificate', text: derBase64(certPem) }],
          },
        ],
      },
    ],
  }
}

function rsaSign(
  data: string,
  keyPem: string,
  algorithm: SignatureAlgorithm,
): string {
  try {
    const signer = createSign(algorithm === 'sha1' ? 'RSA-SHA1' : 'RSA-SHA256')
    signer.update(Buffer.from(data, 'utf8'))
    return signer.sign(keyPem).toString('base64')
  } catch {
    throw new Error('The signing key could not be used.')
  }
}

function derBase64(certPem: string): string {
  return certPem
    .replace(/-----(BEGIN|END) CERTIFICATE-----/g, '')
    .replace(/\s+/g, '')
}

function buildSignedInfo(
  id: string,
  digestValue: string,
  algorithm: SignatureAlgorithm,
): XmlNode {
  return {
    name: 'SignedInfo',
    children: [
      { name: 'CanonicalizationMethod', attrs: { Algorithm: C14N } },
      {
        name: 'SignatureMethod',
        attrs: { Algorithm: SIGNATURE_URIS[algorithm] },
      },
      {
        name: 'Reference',
        attrs: { URI: `#${id}` },
        children: [
          {
            name: 'Transforms',
            children: [
              { name: 'Transform', attrs: { Algorithm: ENVELOPED } },
              { name: 'Transform', attrs: { Algorithm: C14N } },
            ],
          },
          {
            name: 'DigestMethod',
            attrs: { Algorithm: DIGEST_URIS[algorithm] },
          },
          { name: 'DigestValue', text: digestValue },
        ],
      },
    ],
  }
}
