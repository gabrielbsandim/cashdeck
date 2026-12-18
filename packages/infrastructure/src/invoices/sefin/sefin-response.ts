import { gunzipSync } from 'node:zlib'
import {
  type ClientAddress,
  type DistributedNfse,
  type NfseLot,
} from '@cashdeck/application'
import { isoCurrency } from '@/invoices/bacen-currency'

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

// indexOf, not a lazy regex: a hostile document of unclosed tags stays linear.
function readBlock(xml: string, name: string): string {
  const start = xml.indexOf(`<${name}>`)
  const close = `</${name}>`
  const end = start < 0 ? -1 : xml.indexOf(close, start)
  if (end < 0) return ''
  return xml.slice(start, end + close.length)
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

// Letters stay: an alphanumeric CNPJ keeps them in the DPS id (dps-xml.ts).
const DPS_ID = /<infDPS\s+Id="(DPS[0-9A-Z]{42})"/
const COUNTRY = /^[A-Z]{2}$/
const ISSUED_ON = /^(\d{4}-\d{2}-\d{2})T/
// cTribNac opens with the LC 116 item and subitem, which the app stores as 01.01.
const SERVICE_ITEM = /^(\d{2})(\d{2})\d*$/
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}
const ENTITY = /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g

function entityText(entity: string): string {
  if (entity.startsWith('#x')) {
    return String.fromCodePoint(parseInt(entity.slice(2), 16))
  }
  if (entity.startsWith('#'))
    return String.fromCodePoint(Number(entity.slice(1)))
  return NAMED_ENTITIES[entity] ?? ''
}

// readTag keeps the escaped text; names and descriptions reach the user decoded.
function readText(xml: string, name: string): string | null {
  const text = readTag(xml, name)
  return (
    text?.replace(ENTITY, (_, entity: string) => entityText(entity)) ?? null
  )
}

function serviceCodeOf(cTribNac: string): string | null {
  const match = SERVICE_ITEM.exec(cTribNac)
  return match ? `${match[1]}.${match[2]}` : null
}

// A Brazilian id means a Brazilian taker; a foreign one must name its country,
// so it is never saved as BR by default.
function countryOf(toma: string, nsu: number): string {
  if (!toma || readTag(toma, 'CNPJ') || readTag(toma, 'CPF')) return 'BR'
  const country = readTag(readBlock(toma, 'endExt'), 'cPais') ?? ''
  if (!COUNTRY.test(country)) {
    throw new Error(`The NFS-e at NSU ${nsu} names no taker country.`)
  }
  return country
}

function takerOf(xml: string, nsu: number): DistributedNfse['taker'] {
  const toma = readBlock(xml, 'toma')
  const taxId =
    readTag(toma, 'CNPJ') ?? readTag(toma, 'CPF') ?? readTag(toma, 'NIF')
  return {
    name: readText(toma, 'xNome') ?? '',
    taxId,
    country: countryOf(toma, nsu),
    address: foreignAddressOf(toma),
  }
}

// An incomplete address is dropped: a later export could not be sent with it.
function foreignAddressOf(toma: string): ClientAddress | null {
  if (!readBlock(toma, 'endExt')) return null
  const street = readText(toma, 'xLgr')
  const number = readText(toma, 'nro')
  const district = readText(toma, 'xBairro')
  const city = readText(toma, 'xCidade')
  const state = readText(toma, 'xEstProvReg')
  const postalCode = readText(toma, 'cEndPost')
  if (!street || !number || !district || !city || !state || !postalCode) {
    return null
  }
  const complement = readText(toma, 'xCpl')
  return { street, number, complement, district, city, state, postalCode }
}

// A currency the app does not map leaves the note in BRL instead of stopping
// the import.
function foreignOf(xml: string): DistributedNfse['foreign'] {
  const trade = readBlock(xml, 'comExt')
  const currency = isoCurrency(readTag(trade, 'tpMoeda') ?? '')
  const cents = centsOf(readTag(trade, 'vFatura') ?? '')
  return currency && cents ? { currency, cents } : null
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
  const issuedOn = ISSUED_ON.exec(readTag(xml, 'dhEmi') ?? '')?.[1]
  const serviceCode = serviceCodeOf(readTag(xml, 'cTribNac') ?? '')
  const description = readText(xml, 'xDescServ')
  if (!issuedOn || !serviceCode || !description) {
    throw new Error(
      `The NFS-e at NSU ${nsu} has no readable emission date, service code or description.`,
    )
  }
  return {
    accessKey,
    number,
    competence,
    brlCents,
    isExport: readTag(xml, 'tribISSQN') === '3',
    issuedOn,
    serviceCode,
    description,
    dpsId: DPS_ID.exec(xml)?.[1] ?? null,
    foreign: foreignOf(xml),
    taker: takerOf(xml, nsu),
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

const FOUND = 'DOCUMENTOS_LOCALIZADOS'
// E2220: nothing after the NSU asked; E2230: nothing at it.
const NOTHING_CODES = new Set(['E2220', 'E2230'])

export class AdnRefusedError extends Error {
  constructor(
    readonly status: number,
    body: string,
    nsu: number,
  ) {
    super(
      `The ADN refused the documents after NSU ${nsu} (${status}): ${rejectionText(body)}`,
    )
    this.name = 'AdnRefusedError'
  }
}

function foundNothing(
  envelope: Record<string, unknown>,
  body: string,
): boolean {
  if (!body.trim()) return true
  if (envelope.statusprocessamento === NOTHING_FOUND) return true
  const codes = readRejections(body).map(({ code }) => code)
  return codes.every(code => NOTHING_CODES.has(code))
}

// Notes the company took also come back; only its own are revenue, but every
// NSU read moves the cursor, so a document that cannot be classified throws.
export function readDistribution(
  status: number,
  body: string,
  companyCnpj: string,
  nsu: number,
): NfseLot {
  const empty = { lastNsu: nsu, notes: [], cancelledKeys: [] }
  const parsed = parseJson(body)
  const envelope = isRecord(parsed) ? lowerKeys(parsed) : {}
  if (status === 404 && foundNothing(envelope, body)) return empty
  if (status < 200 || status >= 300) {
    throw new AdnRefusedError(status, body, nsu)
  }
  if (envelope.statusprocessamento === NOTHING_FOUND) return empty
  if (envelope.statusprocessamento === REJECTED) {
    throw new AdnRefusedError(status, body, nsu)
  }
  if (
    envelope.statusprocessamento !== FOUND ||
    !Array.isArray(envelope.lotedfe)
  ) {
    throw new Error(
      `The ADN answered the documents after NSU ${nsu} in an unknown shape.`,
    )
  }
  const entries = envelope.lotedfe.map(readEntryOf)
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
  switch (entry.kind.toUpperCase()) {
    case 'EVENTO':
      return collectEvent(lot, entry)
    case 'NFSE':
      return collectNote(lot, entry, companyCnpj)
    default:
      throw new Error(`The document at NSU ${entry.nsu} is of an unknown kind.`)
  }
}

function collectEvent(lot: NfseLot, entry: LotEntry): void {
  if (!CANCELLING_ELEMENT.test(entry.xml)) return
  const key = readTag(entry.xml, 'chNFSe')
  if (!key) {
    throw new Error(`The cancellation at NSU ${entry.nsu} names no NFS-e.`)
  }
  lot.cancelledKeys.push(key)
}

function collectNote(lot: NfseLot, entry: LotEntry, companyCnpj: string): void {
  const emit = readBlock(entry.xml, 'emit')
  const issuer = readTag(emit, 'CNPJ') ?? readTag(emit, 'CPF')
  if (!issuer) {
    throw new Error(`The NFS-e at NSU ${entry.nsu} names no issuer.`)
  }
  if (issuer !== companyCnpj) return
  lot.notes.push(readNote(entry.xml, entry.accessKey, entry.nsu))
}
