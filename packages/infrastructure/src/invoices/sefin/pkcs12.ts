import { ValidationError } from '@cashdeck/domain'
import forge from 'node-forge'

export type ParsedCertificate = {
  keyPem: string
  certPem: string
  // DER of the leaf, as XMLDSig embeds it in X509Certificate.
  certificateBase64: string
  cnpj: string | null
  subject: string
  validUntil: Date
}

// Messages are fixed strings and no cause is attached: the forge error can
// carry fragments of the file, and the password must never reach a log.
const UNREADABLE =
  'The certificate could not be opened. Check the file and the password.'
const WITHOUT_KEY = 'The certificate file has no private key.'
const WITHOUT_PAIR =
  'The certificate file has no certificate for its private key.'

const OID_SHROUDED_KEY_BAG = '1.2.840.113549.1.12.10.1.2'
const OID_KEY_BAG = '1.2.840.113549.1.12.10.1.1'
const OID_CERT_BAG = '1.2.840.113549.1.12.10.1.3'

export function readPkcs12(
  base64: string,
  password: string,
): ParsedCertificate {
  const p12 = openPkcs12(base64, password)
  const key = findPrivateKey(p12)
  const leaf = findLeafCertificate(p12, key)
  const subject = commonName(leaf)
  return {
    keyPem: forge.pki.privateKeyToPem(key),
    certPem: forge.pki.certificateToPem(leaf),
    certificateBase64: forge.util.encode64(
      forge.asn1.toDer(forge.pki.certificateToAsn1(leaf)).getBytes(),
    ),
    cnpj: cnpjOf(subject),
    subject,
    validUntil: leaf.validity.notAfter,
  }
}

function openPkcs12(base64: string, password: string): forge.pkcs12.Pkcs12Pfx {
  if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) throw new ValidationError(UNREADABLE)
  try {
    const der = forge.util.decode64(base64)
    return forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(der), password)
  } catch {
    throw new ValidationError(UNREADABLE)
  }
}

function findPrivateKey(p12: forge.pkcs12.Pkcs12Pfx): forge.pki.rsa.PrivateKey {
  const key = [OID_SHROUDED_KEY_BAG, OID_KEY_BAG]
    .flatMap(bagType => bagsOf(p12, bagType))
    .find(bag => bag.key)?.key
  if (!key) throw new ValidationError(WITHOUT_KEY)
  return key as forge.pki.rsa.PrivateKey
}

// A chain lists its certificates in any order; the leaf is the one whose
// public modulus matches the private key.
function findLeafCertificate(
  p12: forge.pkcs12.Pkcs12Pfx,
  key: forge.pki.rsa.PrivateKey,
): forge.pki.Certificate {
  const leaf = bagsOf(p12, OID_CERT_BAG)
    .flatMap(bag => (bag.cert ? [bag.cert] : []))
    .find(
      cert =>
        (cert.publicKey as forge.pki.rsa.PublicKey).n?.compareTo(key.n) === 0,
    )
  if (!leaf) throw new ValidationError(WITHOUT_PAIR)
  return leaf
}

function bagsOf(
  p12: forge.pkcs12.Pkcs12Pfx,
  bagType: string,
): forge.pkcs12.Bag[] {
  return p12.getBags({ bagType })[bagType] ?? []
}

function commonName(certificate: forge.pki.Certificate): string {
  const field = certificate.subject.getField('CN')
  return typeof field?.value === 'string' ? field.value : ''
}

// An ICP-Brasil e-CNPJ names its holder as "LEGAL NAME:<CNPJ>"; a CNPJ may carry letters.
function cnpjOf(subject: string): string | null {
  return /:([0-9A-Z]{14})$/.exec(subject.trim())?.[1] ?? null
}
