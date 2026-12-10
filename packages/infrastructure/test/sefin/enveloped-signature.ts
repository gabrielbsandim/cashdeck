import { createHash, createVerify, X509Certificate } from 'node:crypto'

const DSIG = 'http://www.w3.org/2000/09/xmldsig#'

const SIGNATURES: Record<string, string> = {
  'http://www.w3.org/2000/09/xmldsig#rsa-sha1': 'RSA-SHA1',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256': 'RSA-SHA256',
}

const DIGESTS: Record<string, string> = {
  'http://www.w3.org/2000/09/xmldsig#sha1': 'sha1',
  'http://www.w3.org/2001/04/xmlenc#sha256': 'sha256',
}

function must<T>(value: T | null | undefined, what: string): T {
  if (value == null) throw new Error(`missing ${what}`)
  return value
}

function attrOf(xml: string, tag: string, name: string): string {
  const open = must(new RegExp(`<${tag}\\b[^>]*>`).exec(xml), tag)[0]
  return must(new RegExp(`\\s${name}="([^"]*)"`).exec(open), name)[1] as string
}

function textOf(xml: string, tag: string): string {
  const match = must(
    new RegExp(`<${tag}\\b[^>]*>([^<]*)</${tag}>`).exec(xml),
    tag,
  )
  return (match[1] as string).replace(/\s+/g, '')
}

function withNamespace(element: string, tag: string, namespace: string) {
  const open = must(/^<[^>]*>/.exec(element), tag)[0]
  if (open.includes(' xmlns=')) return element
  return element.replace(`<${tag}`, `<${tag} xmlns="${namespace}"`)
}

// Independent of the production signer: rebuilds the two canonical byte
// strings from the serialized document and checks digest and signature value.
export function verifyEnvelopedSignature(
  xml: string,
  signedTag: string,
): boolean {
  try {
    const rootNamespace = must(
      /<(?!\?)[A-Za-z][^>]*?\sxmlns="([^"]+)"/.exec(xml),
      'root namespace',
    )[1] as string
    const signature = must(
      /<Signature\b[\s\S]*<\/Signature>/.exec(xml),
      'Signature',
    )[0]
    const signedInfo = must(
      /<SignedInfo\b[\s\S]*?<\/SignedInfo>/.exec(signature),
      'SignedInfo',
    )[0]
    const element = must(
      new RegExp(`<${signedTag}\\b[\\s\\S]*?</${signedTag}>`).exec(xml),
      signedTag,
    )[0]

    const id = attrOf(element, signedTag, 'Id')
    if (attrOf(signedInfo, 'Reference', 'URI') !== `#${id}`) return false

    const digest = must(
      DIGESTS[attrOf(signedInfo, 'DigestMethod', 'Algorithm')],
      'digest',
    )
    const expectedDigest = createHash(digest)
      .update(withNamespace(element, signedTag, rootNamespace), 'utf8')
      .digest('base64')
    if (textOf(signedInfo, 'DigestValue') !== expectedDigest) return false

    const algorithm = must(
      SIGNATURES[attrOf(signedInfo, 'SignatureMethod', 'Algorithm')],
      'signature algorithm',
    )
    const certificate = new X509Certificate(
      Buffer.from(textOf(signature, 'X509Certificate'), 'base64'),
    )
    const verifier = createVerify(algorithm)
    verifier.update(withNamespace(signedInfo, 'SignedInfo', DSIG), 'utf8')
    return verifier.verify(
      certificate.publicKey,
      Buffer.from(textOf(signature, 'SignatureValue'), 'base64'),
    )
  } catch {
    return false
  }
}
