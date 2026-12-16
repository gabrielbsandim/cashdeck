import { gunzipSync } from 'node:zlib'
import { type DistributedNfse, type NfseLot } from '@cashdeck/application'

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

const NOTHING_FOUND = 'NENHUM_DOCUMENTO_LOCALIZADO'
const REJECTED = 'REJEICAO'
const COMPETENCE = /^(\d{4}-\d{2})-\d{2}$/
const AMOUNT = /^(\d+)(?:\.(\d{1,2}))?$/

function readBlock(xml: string, name: string): string {
  return new RegExp(`<${name}>[\\s\\S]*?</${name}>`).exec(xml)?.[0] ?? ''
}

function rejectionText(body: string): string {
  return readRejections(body)
    .map(({ code, message }) => [code, message].filter(Boolean).join(' '))
    .join('; ')
}

// Integer arithmetic: vServ is a decimal string and cents must not drift.
function centsOf(amount: string): number | null {
  const match = AMOUNT.exec(amount)
  if (!match) return null
  const [, units = '', fraction = ''] = match
  return Number(units) * 100 + Number(fraction.padEnd(2, '0'))
}

function takerOf(xml: string): DistributedNfse['taker'] {
  const toma = readBlock(xml, 'toma')
  const taxId =
    readTag(toma, 'CNPJ') ?? readTag(toma, 'CPF') ?? readTag(toma, 'NIF')
  return { name: readTag(toma, 'xNome') ?? '', taxId }
}

function readNote(
  xml: string,
  accessKey: string,
  nsu: number,
): DistributedNfse {
  const number = readTag(xml, 'nNFSe')
  const competence = COMPETENCE.exec(readTag(xml, 'dCompet') ?? '')?.[1]
  const brlCents = centsOf(readTag(xml, 'vServ') ?? '')
  if (!number || !competence || brlCents === null) {
    throw new Error(
      `The NFS-e at NSU ${nsu} has no readable number, competence or amount.`,
    )
  }
  return {
    accessKey,
    number,
    competence,
    brlCents,
    isExport: readTag(xml, 'tribISSQN') === '3',
    taker: takerOf(xml),
  }
}

type LotEntry = { nsu: number; accessKey: string; kind: string; xml: string }

function readEntryOf(entry: unknown): LotEntry {
  const fields = isRecord(entry) ? lowerKeys(entry) : {}
  const nsu = Number(fields.nsu)
  if (!Number.isSafeInteger(nsu)) {
    throw new Error('The ADN lot has a document without an NSU.')
  }
  const xml =
    typeof fields.arquivoxml === 'string' ? gunzip(fields.arquivoxml) : null
  if (!xml) {
    throw new Error(`The document at NSU ${nsu} could not be decompressed.`)
  }
  return {
    nsu,
    accessKey: typeof fields.chaveacesso === 'string' ? fields.chaveacesso : '',
    kind: typeof fields.tipodocumento === 'string' ? fields.tipodocumento : '',
    xml,
  }
}

// Notes the company took also come back; only its own are revenue, but every
// NSU read moves the cursor.
export function readDistribution(
  status: number,
  body: string,
  companyCnpj: string,
  nsu: number,
): NfseLot {
  const empty = { lastNsu: nsu, notes: [], cancelledKeys: [] }
  if (status === 404) return empty
  const parsed = parseJson(body)
  const envelope = isRecord(parsed) ? lowerKeys(parsed) : {}
  const processing = envelope.statusprocessamento
  if (status < 200 || status >= 300 || processing === REJECTED) {
    throw new Error(
      `The ADN refused the documents after NSU ${nsu} (${status}): ${rejectionText(body)}`,
    )
  }
  if (processing === NOTHING_FOUND) return empty
  const entries = (Array.isArray(envelope.lotedfe) ? envelope.lotedfe : []).map(
    readEntryOf,
  )
  const lot: NfseLot = {
    lastNsu: Math.max(nsu, ...entries.map(entry => entry.nsu)),
    notes: [],
    cancelledKeys: [],
  }
  for (const entry of entries) {
    collect(lot, entry, companyCnpj)
  }
  return lot
}

function collect(lot: NfseLot, entry: LotEntry, companyCnpj: string): void {
  if (entry.kind === 'EVENTO') {
    const key = readTag(entry.xml, 'chNFSe')
    if (key && CANCELLING_ELEMENT.test(entry.xml)) lot.cancelledKeys.push(key)
    return
  }
  if (entry.kind !== 'NFSE') return
  if (readTag(readBlock(entry.xml, 'emit'), 'CNPJ') !== companyCnpj) return
  lot.notes.push(readNote(entry.xml, entry.accessKey, entry.nsu))
}
