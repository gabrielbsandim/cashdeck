import {
  type InvoiceDraft,
  type InvoiceIssuer,
  type InvoiceRejection,
  type IssuedInvoice,
  type IssuerScope,
  type NfseDistribution,
  type NfseLot,
  type ProviderCheck,
  ProviderNotConfiguredError,
} from '@cashdeck/application'
import { ValidationError } from '@cashdeck/domain'
import { type Credentials } from '@/credentials/credential-resolver'
import { isTransientStatus, retryRead, type Sleep } from '@/http/retry-read'
import {
  dpsInputFrom,
  layoutEnvironment,
  sefinIssuedAt,
  sefinPayload,
  type SefinTarget,
} from '@/invoices/sefin/dps-draft'
import { renderDanfse } from '@/invoices/sefin/danfse'
import { signDps } from '@/invoices/sefin/dps-xml'
import { signCancellationEvent } from '@/invoices/sefin/evento-xml'
import { readPkcs12, type ParsedCertificate } from '@/invoices/sefin/pkcs12'
import {
  SefinClient,
  type SefinClientConfig,
  type SefinMethod,
  type SefinResponse,
  type SefinService,
  SefinTransportError,
  sefinBaseUrl,
  sefinRootUrls,
} from '@/invoices/sefin/sefin-client'
import {
  AdnRefusedError,
  hasCancellationEvent,
  readDistribution,
  readDpsAnswer,
  readNfse,
  readRejections,
  type SefinNfse,
  type SefinRejection,
} from '@/invoices/sefin/sefin-response'
import { checkWith } from '@/rails/rail-support'

export type SefinIssuerDeps = {
  credentials: Credentials
  environment: SefinTarget
  appVersion: string
  now?: () => Date
  client?: (config: SefinClientConfig) => Pick<SefinClient, 'send'>
  report?: (error: unknown, context: string) => void
  sleep?: Sleep
}

type Sender = Pick<SefinClient, 'send'>
type Session = { cert: ParsedCertificate; sefin: Sender; adn: Sender }
type Presence = 'found' | 'absent' | 'unknown'

const PROVIDER = 'Sefin Nacional'
const CERTIFICATE = 'NFSE_CERTIFICATE'
const SERVICES: readonly SefinService[] = ['sefin', 'adn']
const DPS_ID = /^DPS[0-9A-Z]{42}$/
const ACCESS_KEY = /^[0-9A-Z]{50}$/
// The access key starts with the city (7), ambGer (1) and tpInsc (1), then the CNPJ.
const KEY_CNPJ_START = 9
const KEY_CNPJ_END = 23
// Only the import cron reads the distribution, so nobody waits on these.
const ADN_DELAYS_MS = [2_000, 8_000, 20_000]
const UNREADABLE_CREDENTIAL =
  'The issuer certificate credential could not be read.'

export class SefinNacionalIssuer implements InvoiceIssuer, NfseDistribution {
  readonly id = 'sefin'
  readonly numbering = 'DPS' as const

  constructor(private readonly deps: SefinIssuerDeps) {}

  // The DPS id is the idempotency key here: the same draft keeps its number.
  async issue(
    draft: InvoiceDraft,
    _idempotencyKey?: string,
  ): Promise<IssuedInvoice> {
    const fiscal = draft.fiscal
    if (!fiscal)
      throw new ValidationError('A DPS needs the issuer fiscal profile.')
    const session = await this.session({
      tenantId: draft.tenantId,
      entityId: draft.entityId,
    })
    if (session.cert.cnpj !== unmasked(fiscal.cnpj)) {
      throw new ValidationError(
        'The certificate does not belong to the issuer CNPJ.',
      )
    }
    const input = dpsInputFrom(draft, {
      environment: this.deps.environment,
      issuedAt: sefinIssuedAt(this.now()),
    })
    const signed = await signDps(input, session.cert, {
      appVersion: this.deps.appVersion,
    })
    const presence = await this.presence(session, signed.id)
    if (presence === 'found') return this.byDps(session, signed.id)
    if (presence === 'unknown') {
      throw new Error(
        `${PROVIDER} could not say whether DPS ${signed.id} exists; nothing was sent.`,
      )
    }
    return this.submit(session, signed.id, sefinPayload(signed.xml))
  }

  validate(draft: InvoiceDraft): void {
    // The number is the only part still missing, so any stands in for it.
    dpsInputFrom(
      { ...draft, dps: draft.dps ?? { series: '1', number: 1 } },
      {
        environment: this.deps.environment,
        issuedAt: sefinIssuedAt(this.now()),
      },
    )
  }

  async get(externalId: string, scope: IssuerScope): Promise<IssuedInvoice> {
    const isDps = DPS_ID.test(externalId)
    if (!isDps && !ACCESS_KEY.test(externalId)) {
      throw new ValidationError('This invoice was not issued on the Sefin.')
    }
    const session = await this.session(scope)
    return isDps
      ? this.byDps(session, externalId)
      : this.byKey(session, externalId)
  }

  async after(
    nsu: number,
    scope: IssuerScope,
    taxId: string,
  ): Promise<NfseLot> {
    const session = await this.session(scope)
    const { cnpj } = session.cert
    if (!cnpj || cnpj !== unmasked(taxId)) {
      throw new ValidationError(
        'The certificate does not belong to the company CNPJ.',
      )
    }
    const path = `/DFe/${nsu}?lote=true&cnpjConsulta=${cnpj}`
    const read = async () => {
      const response = await session.adn.send('GET', path)
      return readDistribution(response.status, response.body, cnpj, nsu)
    }
    return retryRead(read, {
      isTransient: isTransientRead,
      sleep: this.deps.sleep,
      delaysMs: ADN_DELAYS_MS,
    })
  }

  async cancel(
    externalId: string,
    reason: string,
    scope: IssuerScope,
  ): Promise<IssuedInvoice> {
    if (!ACCESS_KEY.test(externalId)) {
      throw new ValidationError(
        'Only an invoice the Sefin issued can be cancelled.',
      )
    }
    const session = await this.session(scope)
    const cnpj = session.cert.cnpj
    if (!cnpj || externalId.slice(KEY_CNPJ_START, KEY_CNPJ_END) !== cnpj) {
      throw new ValidationError(
        'The certificate does not belong to the CNPJ of this invoice.',
      )
    }
    const signed = await signCancellationEvent(
      {
        accessKey: externalId,
        cnpj,
        reason,
        environment: layoutEnvironment(this.deps.environment),
        at: this.now(),
        appVersion: this.deps.appVersion,
      },
      session.cert,
    )
    const path = `/nfse/${externalId}/eventos`
    const payload = {
      pedidoRegistroEventoXmlGZipB64: sefinPayload(signed.xml).dpsXmlGZipB64,
    }
    let response: SefinResponse
    try {
      response = await session.sefin.send('POST', path, payload)
    } catch (error) {
      if (neverArrived(error)) throw error
      this.report(error, `POST ${path}`)
      return this.confirmCancellation(session, externalId, error)
    }
    if (isSuccess(response.status)) return cancelled(externalId)
    const failure = isClientError(response.status)
      ? new ValidationError(
          `${PROVIDER} refused the cancellation: ${describe(readRejections(response.body))}`,
        )
      : statusError(response, 'POST', path)
    return this.confirmCancellation(session, externalId, failure)
  }

  async download(url: string, scope: IssuerScope): Promise<Uint8Array> {
    const target = this.target(url)
    const session = await this.session(scope)
    const response = await session[target.service].send('GET', target.path)
    expectSuccess(response, 'GET', target.path)
    return new TextEncoder().encode(readNfse(response.body).xml)
  }

  // The Sefin serves no PDF since NT 008/2026; the emitter renders the DANFSe.
  renderPdf(
    xml: Uint8Array,
    options: { cancelled: boolean },
  ): Promise<Uint8Array> {
    return renderDanfse(new TextDecoder().decode(xml), {
      cancelled: options.cancelled,
      report: (error, context) => this.report(error, context),
    })
  }

  check(scope: IssuerScope): Promise<ProviderCheck> {
    return checkWith(PROVIDER, async () => {
      const cert = await this.certificate(scope)
      if (!cert.cnpj) throw new ValidationError('The certificate has no CNPJ.')
      if (cert.validUntil.getTime() <= this.now().getTime()) {
        throw new ValidationError(
          `The certificate expired on ${cert.validUntil.toISOString().slice(0, 10)}.`,
        )
      }
    })
  }

  // HEAD after a refusal or a lost answer tells a DPS the Sefin kept apart
  // from one it never took, with no list of duplicate codes to trust.
  private async submit(
    session: Session,
    id: string,
    payload: unknown,
  ): Promise<IssuedInvoice> {
    let response: SefinResponse
    try {
      response = await session.sefin.send('POST', '/nfse', payload)
    } catch (error) {
      if (neverArrived(error)) throw error
      this.report(error, `POST /nfse ${id}`)
      return this.afterSilence(session, id)
    }
    if (isSuccess(response.status)) return this.accepted(session, id, response)
    if (isClientError(response.status))
      return this.refused(session, id, response)
    return this.afterSilence(session, id)
  }

  private async accepted(
    session: Session,
    id: string,
    response: SefinResponse,
  ): Promise<IssuedInvoice> {
    try {
      return this.issued(readNfse(response.body))
    } catch (error) {
      this.report(error, `POST /nfse ${id}`)
      return this.afterSilence(session, id)
    }
  }

  private async refused(
    session: Session,
    id: string,
    response: SefinResponse,
  ): Promise<IssuedInvoice> {
    const rejection = rejectionFrom(readRejections(response.body))
    const presence = await this.presence(session, id)
    if (presence === 'found') return this.byDps(session, id)
    // A refusal the HEAD cannot confirm may be a DPS the Sefin kept; REJECTED
    // would invite a second NFS-e under a new number.
    if (presence === 'unknown') return { ...processing(id), rejection }
    return {
      externalId: id,
      number: null,
      status: 'REJECTED',
      pdfUrl: null,
      xmlUrl: null,
      rejection,
    }
  }

  private async afterSilence(
    session: Session,
    id: string,
  ): Promise<IssuedInvoice> {
    const presence = await this.presence(session, id)
    if (presence === 'found') return this.byDps(session, id)
    if (presence === 'absent') {
      throw new Error(
        `${PROVIDER} did not keep DPS ${id}; it can be sent again.`,
      )
    }
    return processing(id)
  }

  private async presence(session: Session, id: string): Promise<Presence> {
    const path = dpsPath(id)
    try {
      const { status } = await session.sefin.send('HEAD', path)
      if (status === 200) return 'found'
      if (status === 404) return 'absent'
      this.report(statusError({ status }, 'HEAD', path), `HEAD ${path}`)
      return 'unknown'
    } catch (error) {
      this.report(error, `HEAD ${path}`)
      return 'unknown'
    }
  }

  private async byDps(session: Session, id: string): Promise<IssuedInvoice> {
    const path = dpsPath(id)
    const response = await session.sefin.send('GET', path)
    if (response.status === 404) return processing(id)
    expectSuccess(response, 'GET', path)
    const answer = readDpsAnswer(response.body)
    if (answer.nfse) return this.issued(answer.nfse)
    if (!answer.accessKey || !ACCESS_KEY.test(answer.accessKey)) {
      throw new Error(`${PROVIDER} answered DPS ${id} without a valid key.`)
    }
    return this.byKey(session, answer.accessKey)
  }

  private async byKey(session: Session, key: string): Promise<IssuedInvoice> {
    const path = `/nfse/${key}`
    const response = await session.sefin.send('GET', path)
    expectSuccess(response, 'GET', path)
    const issued = this.issued(readNfse(response.body))
    if (await this.listsCancellation(session, key)) {
      return { ...issued, status: 'CANCELLED' }
    }
    return issued
  }

  // A failure here only delays seeing a cancellation, so it is reported, not thrown.
  private async listsCancellation(
    session: Session,
    key: string,
  ): Promise<boolean> {
    const path = `/NFSe/${key}/Eventos`
    try {
      const response = await session.adn.send('GET', path)
      if (response.status === 404) return false
      expectSuccess(response, 'GET', path)
      return hasCancellationEvent(response.body)
    } catch (error) {
      this.report(error, `GET ${path}`)
      return false
    }
  }

  private async confirmCancellation(
    session: Session,
    key: string,
    failure: unknown,
  ): Promise<IssuedInvoice> {
    if (await this.listsCancellation(session, key)) return cancelled(key)
    throw failure
  }

  private issued(nfse: SefinNfse): IssuedInvoice {
    if (!ACCESS_KEY.test(nfse.accessKey)) {
      throw new Error(`${PROVIDER} answered a key in an unknown format.`)
    }
    return {
      externalId: nfse.accessKey,
      number: nfse.number,
      status: 'ISSUED',
      pdfUrl: null,
      xmlUrl: `${sefinBaseUrl(this.deps.environment, 'sefin')}/nfse/${nfse.accessKey}`,
    }
  }

  private target(url: string): { service: SefinService; path: string } {
    const parsed = URL.canParse(url) ? new URL(url) : null
    const match = SERVICES.flatMap(service =>
      sefinRootUrls(this.deps.environment, service).map(root => ({
        service,
        root: new URL(root),
      })),
    ).find(({ root }) => parsed !== null && isUnder(parsed, root))
    if (!parsed || !match) {
      throw new ValidationError('This document is not on the Sefin or the ADN.')
    }
    return {
      service: match.service,
      path: parsed.pathname.slice(match.root.pathname.length),
    }
  }

  private async session(scope: IssuerScope): Promise<Session> {
    const cert = await this.certificate(scope)
    const connect =
      this.deps.client ??
      ((config: SefinClientConfig) => new SefinClient(config))
    const config = {
      environment: this.deps.environment,
      certificate: { key: cert.keyPem, cert: cert.certPem },
    }
    return {
      cert,
      sefin: connect({ ...config, service: 'sefin' }),
      adn: connect({ ...config, service: 'adn' }),
    }
  }

  // The resolver falls back to a tenant-wide or env certificate; issue and
  // cancel compare its CNPJ before they send anything.
  private async certificate(scope: IssuerScope): Promise<ParsedCertificate> {
    const stored = await this.deps.credentials.get(CERTIFICATE, scope)
    if (!stored) throw new ProviderNotConfiguredError(PROVIDER)
    const { base64, password } = parseCredential(stored)
    return readPkcs12(base64, password)
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  private report(error: unknown, context: string): void {
    const report = this.deps.report ?? logFailure
    report(error, context)
  }
}

// The DPS routes take the 42 characters after the "DPS" prefix (E2400 otherwise).
function dpsPath(id: string): string {
  return `/dps/${id.slice('DPS'.length)}`
}

function logFailure(error: unknown, context: string): void {
  const message = error instanceof Error ? error.message : 'unknown failure'
  console.error(`${PROVIDER} ${context}: ${message}`)
}

function parseCredential(stored: string): { base64: string; password: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(stored)
  } catch {
    throw new ValidationError(UNREADABLE_CREDENTIAL)
  }
  const { base64, password } = (parsed ?? {}) as Record<string, unknown>
  if (typeof base64 !== 'string' || typeof password !== 'string') {
    throw new ValidationError(UNREADABLE_CREDENTIAL)
  }
  return { base64, password }
}

function isUnder(url: URL, root: URL): boolean {
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    url.port === '' &&
    url.hostname === root.hostname &&
    url.pathname.startsWith(`${root.pathname}/`)
  )
}

function isTransientRead(error: unknown): boolean {
  if (error instanceof SefinTransportError) return error.kind !== 'timeout'
  return error instanceof AdnRefusedError && isTransientStatus(error.status)
}

function neverArrived(error: unknown): boolean {
  return error instanceof SefinTransportError && error.kind === 'unreachable'
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300
}

function isClientError(status: number): boolean {
  return status >= 400 && status < 500
}

// Messages name the status and path only: a body holds the taker's data.
function statusError(
  response: Pick<SefinResponse, 'status'>,
  method: SefinMethod,
  path: string,
): Error {
  return new Error(
    `${PROVIDER} answered ${response.status} to ${method} ${path}.`,
  )
}

function expectSuccess(
  response: SefinResponse,
  method: SefinMethod,
  path: string,
): void {
  if (!isSuccess(response.status)) throw statusError(response, method, path)
}

function describe(rejections: SefinRejection[]): string {
  return rejections
    .map(({ code, message }) => (message ? `${code}: ${message}` : code))
    .join('; ')
}

function rejectionFrom(rejections: SefinRejection[]): InvoiceRejection {
  const [first] = rejections
  return { code: first?.code ?? '', message: describe(rejections) }
}

function processing(id: string): IssuedInvoice {
  return {
    externalId: id,
    number: null,
    status: 'PROCESSING',
    pdfUrl: null,
    xmlUrl: null,
  }
}

function cancelled(key: string): IssuedInvoice {
  return {
    externalId: key,
    number: null,
    status: 'CANCELLED',
    pdfUrl: null,
    xmlUrl: null,
  }
}

function unmasked(taxId: string): string {
  return taxId.replace(/[./\-\s]/g, '')
}
