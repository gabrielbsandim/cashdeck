import { request as httpsRequest, type RequestOptions } from 'node:https'

export type SefinEnvironment = 'production' | 'restricted'
// adn serves the events of an access key; the sefin host answers 405 to that list.
export type SefinService = 'sefin' | 'adn'
export type SefinMethod = 'GET' | 'POST' | 'HEAD'
export type SefinResponse = { status: number; body: string }

// unreachable: the request never left, so it is safe to send again.
// indeterminate and timeout: the Sefin may have accepted it; ask before resending.
export type SefinFailure = 'unreachable' | 'indeterminate' | 'timeout'

export type SefinClientConfig = {
  environment: SefinEnvironment
  // PEM, read out of the A1 certificate.
  certificate: { key: string; cert: string }
  service?: SefinService
  timeoutMs?: number
  request?: typeof httpsRequest
}

const SERVICES: Record<
  SefinService,
  { hosts: Record<SefinEnvironment, string>; root: string }
> = {
  sefin: {
    hosts: {
      production: 'sefin.nfse.gov.br',
      restricted: 'sefin.producaorestrita.nfse.gov.br',
    },
    root: '/SefinNacional',
  },
  adn: {
    hosts: {
      production: 'adn.nfse.gov.br',
      restricted: 'adn.producaorestrita.nfse.gov.br',
    },
    root: '/contribuintes',
  },
}

const DEFAULT_TIMEOUT_MS = 30_000

// A whitelist of failures before the request was written: an unknown code must
// fall on the side that asks the Sefin, never on the side that issues twice.
const NEVER_ARRIVED = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPROTO',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
])

export class SefinTransportError extends Error {
  readonly code = 'SEFIN_TRANSPORT_ERROR'

  constructor(
    readonly kind: SefinFailure,
    readonly method: SefinMethod,
    readonly path: string,
    detail: string,
  ) {
    super(`Sefin ${method} ${path} ${detail}`)
    this.name = 'SefinTransportError'
  }
}

export function sefinBaseUrl(
  environment: SefinEnvironment,
  service: SefinService,
): string {
  const { hosts, root } = SERVICES[service]
  return `https://${hosts[environment]}${root}`
}

function classify(error: unknown): SefinFailure {
  const code = (error as NodeJS.ErrnoException).code ?? ''
  return NEVER_ARRIVED.has(code) ? 'unreachable' : 'indeterminate'
}

// node:https, not fetch: the Sefin requires a client certificate, which fetch cannot present.
export class SefinClient {
  constructor(private readonly config: SefinClientConfig) {}

  send(
    method: SefinMethod,
    path: string,
    json?: unknown,
  ): Promise<SefinResponse> {
    const { certificate, environment } = this.config
    const service = SERVICES[this.config.service ?? 'sefin']
    const timeout = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const body = json === undefined ? null : JSON.stringify(json)
    const headers: RequestOptions['headers'] = body
      ? {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        }
      : { Accept: 'application/json' }
    const send = this.config.request ?? httpsRequest

    return new Promise((resolve, reject) => {
      let settled = false
      const fail = (kind: SefinFailure, detail: string) => {
        if (settled) return
        settled = true
        reject(new SefinTransportError(kind, method, path, detail))
      }
      let req: ReturnType<typeof send>
      try {
        req = send(
          {
            hostname: service.hosts[environment],
            port: 443,
            method,
            path: `${service.root}${path}`,
            key: certificate.key,
            cert: certificate.cert,
            timeout,
            headers,
          },
          res => {
            const chunks: Buffer[] = []
            res.on('data', (chunk: Buffer) => chunks.push(chunk))
            res.on('error', () =>
              fail('indeterminate', 'lost the connection while answering'),
            )
            res.on('end', () => {
              if (settled) return
              settled = true
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              })
            })
          },
        )
      } catch {
        // Thrown before any byte left, by a key or certificate node cannot load.
        fail('unreachable', 'could not load the client certificate')
        return
      }
      req.on('timeout', () => {
        fail('timeout', `got no answer within ${timeout} ms`)
        req.destroy()
      })
      // The socket's own message can carry TLS detail; only its class is kept.
      req.on('error', error => {
        const kind = classify(error)
        fail(
          kind,
          kind === 'unreachable'
            ? 'could not reach the server'
            : 'lost the connection',
        )
      })
      if (body) req.write(body)
      req.end()
    })
  }
}
