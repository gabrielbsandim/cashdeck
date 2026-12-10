import forge from 'node-forge'

export type CertificateFixture = {
  pfxBase64: string
  password: string
  certificateBase64: string
  commonName: string
  notAfter: Date
}

export type CertificateFixtureOptions = {
  commonName: string
  password?: string
  notAfter?: Date
  withChain?: boolean
  withoutKey?: boolean
}

const NOT_BEFORE = new Date('2026-01-01T00:00:00.000Z')
const DEFAULT_NOT_AFTER = new Date('2027-01-01T00:00:00.000Z')

// 1024-bit keys keep the suite fast; nothing here protects anything.
export function buildCertificateFixture(
  options: CertificateFixtureOptions,
): CertificateFixture {
  const password = options.password ?? 'fixture-password'
  const keys = forge.pki.rsa.generateKeyPair(1024)
  const certificate = makeCertificate(
    keys,
    options.commonName,
    options.notAfter,
  )
  const certificates = options.withChain
    ? [
        makeCertificate(forge.pki.rsa.generateKeyPair(1024), 'OTHER TEST CA'),
        certificate,
      ]
    : [certificate]
  const asn1 = forge.pkcs12.toPkcs12Asn1(
    options.withoutKey ? null : keys.privateKey,
    certificates,
    password,
    { algorithm: '3des' },
  )
  return {
    pfxBase64: forge.util.encode64(forge.asn1.toDer(asn1).getBytes()),
    password,
    certificateBase64: forge.util.encode64(
      forge.asn1.toDer(forge.pki.certificateToAsn1(certificate)).getBytes(),
    ),
    commonName: options.commonName,
    notAfter: certificate.validity.notAfter,
  }
}

function makeCertificate(
  keys: forge.pki.rsa.KeyPair,
  commonName: string,
  notAfter?: Date,
): forge.pki.Certificate {
  const certificate = forge.pki.createCertificate()
  certificate.publicKey = keys.publicKey
  certificate.serialNumber = '01'
  certificate.validity.notBefore = NOT_BEFORE
  certificate.validity.notAfter = notAfter ?? DEFAULT_NOT_AFTER
  const attrs = [{ name: 'commonName', value: commonName }]
  certificate.setSubject(attrs)
  certificate.setIssuer(attrs)
  certificate.sign(keys.privateKey)
  return certificate
}

export function pfxParts(fixture: CertificateFixture): {
  keyPem: string
  certPem: string
} {
  const keyOid = forge.pki.oids.pkcs8ShroudedKeyBag as string
  const certOid = forge.pki.oids.certBag as string
  const asn1 = forge.asn1.fromDer(forge.util.decode64(fixture.pfxBase64))
  const p12 = forge.pkcs12.pkcs12FromAsn1(asn1, fixture.password)
  const key = p12.getBags({ bagType: keyOid })[keyOid]?.[0]?.key as
    | forge.pki.rsa.PrivateKey
    | undefined
  const bags = p12.getBags({ bagType: certOid })[certOid] ?? []
  const cert = bags
    .map(bag => bag.cert)
    .find(
      candidate =>
        (candidate?.publicKey as forge.pki.rsa.PublicKey).n.toString(16) ===
        key?.n.toString(16),
    )
  if (!key || !cert) throw new Error('fixture without key or certificate')
  return {
    keyPem: forge.pki.privateKeyToPem(key),
    certPem: forge.pki.certificateToPem(cert),
  }
}
