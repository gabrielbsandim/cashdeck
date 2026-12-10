import { gunzipSync } from 'node:zlib'

export type SefinNfse = { accessKey: string; number: string; xml: string }
export type SefinRejection = { code: string; message: string }

export const UNREADABLE_REJECTION = 'sefin_unreadable'

// Remote input: a decompressed document past this is refused, not inflated.
const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024

// Every event that ends an NFS-e: cancellation, and the three substitution or
// official cancellations that the ADN records against the same key.
const CANCELLING_ELEMENT =
  /<(?:[A-Za-z0-9_.-]+:)?e(?:101101|105102|105104|305101)(?![0-9])/

const BASE64 = /^[A-Za-z0-9+/\s]+=*$/

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function lowerKeys(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key.toLowerCase(), value]),
  )
}

function gunzip(encoded: string): string | null {
  try {
    return gunzipSync(Buffer.from(encoded, 'base64'), {
      maxOutputLength: MAX_DOCUMENT_BYTES,
    }).toString('utf8')
  } catch {
    return null
  }
}

function readTag(xml: string, name: string): string | null {
  const match = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)
  return match?.[1]?.trim() || null
}

// Messages never quote the body: it holds the taker's data and the signed document.
export function readNfse(body: string): SefinNfse {
  const parsed = parseJson(body)
  if (!isRecord(parsed))
    throw new Error('The Sefin answer is not a JSON object.')
  const envelope = lowerKeys(parsed)
  const accessKey = envelope.chaveacesso
  const encoded = envelope.nfsexmlgzipb64
  if (typeof accessKey !== 'string' || !accessKey) {
    throw new Error('The Sefin answer has no access key.')
  }
  if (typeof encoded !== 'string')
    throw new Error('The Sefin answer has no NFS-e.')
  const xml = gunzip(encoded)
  if (!xml)
    throw new Error('The NFS-e in the Sefin answer could not be decompressed.')
  const number = readTag(xml, 'nNFSe')
  if (!number) throw new Error('The NFS-e in the Sefin answer has no number.')
  return { accessKey, number, xml }
}

// GET /dps/{id} may answer the whole NFS-e envelope or only its access key.
export function readDpsAnswer(body: string): {
  accessKey: string | null
  nfse: SefinNfse | null
} {
  const parsed = parseJson(body)
  if (!isRecord(parsed))
    throw new Error('The Sefin answer is not a JSON object.')
  const envelope = lowerKeys(parsed)
  const accessKey =
    typeof envelope.chaveacesso === 'string' && envelope.chaveacesso
      ? envelope.chaveacesso
      : null
  if (!accessKey || envelope.nfsexmlgzipb64 === undefined)
    return { accessKey, nfse: null }
  return { accessKey, nfse: readNfse(body) }
}

function readEntry(entry: unknown): SefinRejection {
  const fields = isRecord(entry) ? lowerKeys(entry) : {}
  const text = (key: string) =>
    typeof fields[key] === 'string' ? fields[key] : ''
  const code = text('codigo')
  const message = [text('descricao'), text('complemento')]
    .filter(Boolean)
    .join(': ')
  if (!code && !message) return { code: UNREADABLE_REJECTION, message: '' }
  return { code: code || 'sefin_rejected', message }
}

export function readRejections(body: string): SefinRejection[] {
  const parsed = parseJson(body)
  const envelope = isRecord(parsed) ? lowerKeys(parsed) : {}
  const entries = Array.isArray(envelope.erros)
    ? envelope.erros
    : [envelope.erro].filter(entry => entry !== undefined && entry !== null)
  if (entries.length === 0) return [{ code: UNREADABLE_REJECTION, message: '' }]
  return entries.map(readEntry)
}

function decodeDocument(value: string): string | null {
  const trimmed = value.trim()
  if (trimmed.startsWith('<')) return trimmed
  if (trimmed.length < 32 || !BASE64.test(trimmed)) return null
  return gunzip(trimmed)
}

// The ADN does not document the list's envelope, so every string in it that
// decodes to XML is read; depth is bounded because the body is remote input.
function* documentsIn(value: unknown, depth: number): Generator<string> {
  if (depth > 8) return
  if (typeof value === 'string') {
    const document = decodeDocument(value)
    if (document) yield document
    return
  }
  if (typeof value !== 'object' || value === null) return
  for (const item of Object.values(value)) yield* documentsIn(item, depth + 1)
}

export function hasCancellationEvent(body: string): boolean {
  const trimmed = body.trim()
  const documents = trimmed.startsWith('<')
    ? [trimmed]
    : [...documentsIn(parseJson(trimmed), 0)]
  return documents.some(xml => CANCELLING_ELEMENT.test(xml))
}
