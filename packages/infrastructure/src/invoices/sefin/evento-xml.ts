import { ValidationError } from '@cashdeck/domain'
import {
  serializeCanonical,
  type XmlNode,
} from '@/invoices/sefin/canonical-xml'
import {
  NFSE_NAMESPACE,
  toBrIsoDateTime,
  type SefinEnvironment,
  type SignedXml,
} from '@/invoices/sefin/dps-xml'
import type { ParsedCertificate } from '@/invoices/sefin/pkcs12'
import { signElement } from '@/invoices/sefin/xml-dsig'

export const EVENT_CANCELLATION = '101101'
export const EVENT_VERSION = '1.02'

const MIN_REASON = 15
const MAX_REASON = 255

export type CancellationInput = {
  accessKey: string
  cnpj: string
  reason: string
  environment: SefinEnvironment
  at: Date
  appVersion: string
  // cMotivo: 1 issued in error, 2 service not provided, 9 other.
  reasonCode?: '1' | '2' | '9'
}

export function buildCancellationEvent(input: CancellationInput): XmlNode {
  const reason = input.reason.trim()
  if (reason.length < MIN_REASON || reason.length > MAX_REASON) {
    throw new ValidationError(
      `A cancellation reason needs ${MIN_REASON} to ${MAX_REASON} characters.`,
    )
  }
  return {
    name: 'infPedReg',
    xmlns: NFSE_NAMESPACE,
    attrs: { Id: eventId(input.accessKey) },
    children: [
      { name: 'tpAmb', text: input.environment === 'production' ? '1' : '2' },
      { name: 'verAplic', text: input.appVersion },
      { name: 'dhEvento', text: toBrIsoDateTime(input.at) },
      { name: 'CNPJAutor', text: input.cnpj.replace(/[./\-\s]/g, '') },
      { name: 'chNFSe', text: input.accessKey },
      {
        name: `e${EVENT_CANCELLATION}`,
        children: [
          { name: 'xDesc', text: 'Cancelamento de NFS-e' },
          { name: 'cMotivo', text: input.reasonCode ?? '9' },
          { name: 'xMotivo', text: reason },
        ],
      },
    ],
  }
}

export async function signCancellationEvent(
  input: CancellationInput,
  cert: ParsedCertificate,
): Promise<SignedXml> {
  const infPedReg = buildCancellationEvent(input)
  const id = eventId(input.accessKey)
  const signature = await signElement({
    node: infPedReg,
    id,
    keyPem: cert.keyPem,
    certPem: cert.certPem,
    algorithm: 'sha256',
  })
  const { xmlns: _inherited, ...inner } = infPedReg
  const event: XmlNode = {
    name: 'pedRegEvento',
    xmlns: NFSE_NAMESPACE,
    attrs: { versao: EVENT_VERSION },
    children: [inner, signature],
  }
  return { id, xml: serializeCanonical(event) }
}

function eventId(accessKey: string): string {
  return `PRE${accessKey}${EVENT_CANCELLATION}`
}
