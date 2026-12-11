import { EventEmitter } from 'node:events'
import type { ClientRequest, IncomingMessage } from 'node:http'
import type { request as httpsRequest, RequestOptions } from 'node:https'
import { describe, expect, it, vi } from 'vitest'
import {
  SefinClient,
  SefinTransportError,
  sefinBaseUrl,
} from '@/invoices/sefin/sefin-client'

const KEY_PEM =
  '-----BEGIN PRIVATE KEY-----\nQUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=\n-----END PRIVATE KEY-----'
const CERT_PEM =
  '-----BEGIN CERTIFICATE-----\nWllYV1ZVVFNSUVBPTk1MS0pJSEdGRURDQkE=\n-----END CERTIFICATE-----'
const CERTIFICATE = { key: KEY_PEM, cert: CERT_PEM }
const BODY_SECRET = 'confidential-request-body-4471'

class FakeRequest extends EventEmitter {
  written: string[] = []
  ended = false
  timeoutMs: number | undefined
  write = vi.fn((chunk: string | Buffer) => {
    this.written.push(String(chunk))
    return true
  })
  end = vi.fn(() => {
    this.ended = true
    return this
  })
  setTimeout = vi.fn((ms: number, listener?: () => void) => {
    this.timeoutMs = ms
    if (listener) this.on('timeout', listener)
    return this
  })
  destroy = vi.fn((error?: Error) => {
    queueMicrotask(() => {
      if (error) this.emit('error', error)
      this.emit('close')
    })
    return this
  })
}

interface Harness {
  request: typeof httpsRequest
  fake: FakeRequest
  calls: RequestOptions[]
  respond: (status: number, body: string) => void
}

function harness(): Harness {
  const fake = new FakeRequest()
  const calls: RequestOptions[] = []
  let callback: ((res: IncomingMessage) => void) | undefined
  const request = ((
    options: RequestOptions,
    cb?: (res: IncomingMessage) => void,
  ) => {
    calls.push(options)
    callback = cb
    return fake as unknown as ClientRequest
  }) as unknown as typeof httpsRequest
  const respond = (status: number, body: string) => {
    const res = new EventEmitter() as EventEmitter & { statusCode: number }
    res.statusCode = status
    callback?.(res as unknown as IncomingMessage)
    res.emit('data', Buffer.from(body))
    res.emit('end')
  }
  return { request, fake, calls, respond }
}

function socketError(code: string, message = 'socket failure'): Error {
  return Object.assign(new Error(message), { code })
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  return null
}

function clientWith(
  h: Harness,
  overrides: Partial<ConstructorParameters<typeof SefinClient>[0]> = {},
): SefinClient {
  return new SefinClient({
    environment: 'restricted',
    certificate: CERTIFICATE,
    request: h.request,
    ...overrides,
  })
}

function hostOf(options: RequestOptions | undefined): unknown {
  return options?.hostname ?? options?.host
}

describe('sefinBaseUrl (criterion 1: host and path per environment and service)', () => {
  it('points the sefin service at the production host and the /v2 root', () => {
    expect(sefinBaseUrl('production', 'sefin')).toBe(
      'https://sefin.nfse.gov.br/v2',
    )
  })

  it('points the sefin service at the restricted production host and the /SefinNacional root', () => {
    expect(sefinBaseUrl('restricted', 'sefin')).toBe(
      'https://sefin.producaorestrita.nfse.gov.br/SefinNacional',
    )
  })

  it.each([
    ['production', 'https://adn.nfse.gov.br/contribuintes'],
    ['restricted', 'https://adn.producaorestrita.nfse.gov.br/contribuintes'],
  ] as const)('roots the adn service at /contribuintes in %s', (env, url) => {
    expect(sefinBaseUrl(env, 'adn')).toBe(url)
  })

  it('serves the adn service from the adn hosts, not the sefin ones', () => {
    const production = new URL(sefinBaseUrl('production', 'adn'))
    const restricted = new URL(sefinBaseUrl('restricted', 'adn'))
    expect(production.hostname).toBe('adn.nfse.gov.br')
    expect(restricted.hostname).toBe('adn.producaorestrita.nfse.gov.br')
  })
})

describe('SefinClient host and path (criterion 1)', () => {
  it('requests the sefin host with the root prefixed to the path', async () => {
    const h = harness()
    const pending = clientWith(h, { environment: 'production' }).send(
      'GET',
      '/nfse/ABC',
    )
    h.respond(200, '{}')
    await pending
    expect(hostOf(h.calls[0])).toBe('sefin.nfse.gov.br')
    expect(h.calls[0]?.path).toBe('/v2/nfse/ABC')
    expect(h.calls[0]?.method).toBe('GET')
  })

  it('requests the restricted host in the restricted environment', async () => {
    const h = harness()
    const pending = clientWith(h).send('HEAD', '/dps/DPS123')
    h.respond(200, '')
    await pending
    expect(hostOf(h.calls[0])).toBe('sefin.producaorestrita.nfse.gov.br')
    expect(h.calls[0]?.path).toBe('/SefinNacional/dps/DPS123')
    expect(h.calls[0]?.method).toBe('HEAD')
  })

  it('requests the adn host when the service is adn', async () => {
    const h = harness()
    const pending = clientWith(h, { service: 'adn' }).send('GET', '/x')
    h.respond(200, '')
    await pending
    expect(hostOf(h.calls[0])).toBe('adn.producaorestrita.nfse.gov.br')
  })

  it.each(['production', 'restricted'] as const)(
    'prefixes /contribuintes to adn paths in %s',
    async environment => {
      const h = harness()
      const pending = clientWith(h, { service: 'adn', environment }).send(
        'GET',
        '/NFSe/ABC',
      )
      h.respond(200, '{}')
      await pending
      expect(h.calls[0]?.path).toBe('/contribuintes/NFSe/ABC')
    },
  )

  it('never sends /v2 to the restricted sefin host', async () => {
    const h = harness()
    const pending = clientWith(h).send('GET', '/nfse/ABC')
    h.respond(200, '{}')
    await pending
    expect(h.calls[0]?.path).not.toContain('/v2')
  })
})

describe('SefinClient.send response', () => {
  it('resolves with the status and the utf8 body', async () => {
    const h = harness()
    const pending = clientWith(h).send('GET', '/nfse/ABC')
    h.respond(404, '{"erro":"nao encontrado"}')
    await expect(pending).resolves.toEqual({
      status: 404,
      body: '{"erro":"nao encontrado"}',
    })
    expect(h.fake.ended).toBe(true)
  })
})

describe('SefinClient request payload (criterion 4)', () => {
  it('posts the json body with content-type application/json', async () => {
    const h = harness()
    const payload = { dpsXmlGZipB64: 'AAAA', n: 1 }
    const pending = clientWith(h).send('POST', '/nfse', payload)
    h.respond(201, '{}')
    await pending

    const options = h.calls[0]
    expect(options?.method).toBe('POST')
    const headers = Object.fromEntries(
      Object.entries(options?.headers ?? {}).map(([k, v]) => [
        k.toLowerCase(),
        String(v),
      ]),
    )
    expect(headers['content-type']).toContain('application/json')
    expect(h.fake.written.join('')).toBe(JSON.stringify(payload))
  })

  it('hands the key and the cert to the request options', async () => {
    const h = harness()
    const pending = clientWith(h).send('GET', '/nfse/ABC')
    h.respond(200, '{}')
    await pending
    expect(h.calls[0]?.key).toBe(KEY_PEM)
    expect(h.calls[0]?.cert).toBe(CERT_PEM)
  })

  it('writes nothing for a HEAD', async () => {
    const h = harness()
    const pending = clientWith(h).send('HEAD', '/dps/D')
    h.respond(200, '')
    await pending
    expect(h.fake.write).not.toHaveBeenCalled()
  })
})

describe('SefinClient timeout (criterion 2)', () => {
  it('arms the default 30000 ms timeout on every call', async () => {
    const h = harness()
    const pending = clientWith(h).send('GET', '/nfse/ABC')
    h.respond(200, '{}')
    await pending
    expect(h.calls[0]?.timeout ?? h.fake.timeoutMs).toBe(30000)
  })

  it('arms the configured timeout instead of the default', async () => {
    const h = harness()
    const pending = clientWith(h, { timeoutMs: 1234 }).send('GET', '/x')
    h.respond(200, '{}')
    await pending
    expect(h.calls[0]?.timeout ?? h.fake.timeoutMs).toBe(1234)
  })

  it('destroys the request and rejects kind timeout naming method and path', async () => {
    const h = harness()
    const outcome = failureOf(clientWith(h).send('POST', '/nfse', { a: 1 }))
    h.fake.emit('timeout')

    const error = await outcome
    expect(h.fake.destroy).toHaveBeenCalled()
    expect(error).toBeInstanceOf(SefinTransportError)
    expect((error as SefinTransportError).kind).toBe('timeout')
    expect((error as Error).message).toContain('POST')
    expect((error as Error).message).toContain('/nfse')
  })

  it('keeps kind timeout when a late socket error follows the destroy', async () => {
    const h = harness()
    const outcome = failureOf(clientWith(h).send('GET', '/nfse/ABC'))
    h.fake.emit('timeout')
    h.fake.emit('error', socketError('ECONNRESET'))
    expect(((await outcome) as SefinTransportError).kind).toBe('timeout')
  })

  it('does not destroy the request when the response arrives in time', async () => {
    const h = harness()
    const pending = clientWith(h).send('GET', '/nfse/ABC')
    h.respond(200, '{}')
    await expect(pending).resolves.toMatchObject({ status: 200 })
    expect(h.fake.destroy).not.toHaveBeenCalled()
  })
})

describe('SefinClient error classification (criterion 3)', () => {
  it.each(['ECONNREFUSED', 'ENOTFOUND'])(
    'classifies %s as unreachable',
    async code => {
      const h = harness()
      const outcome = failureOf(clientWith(h).send('GET', '/nfse/ABC'))
      h.fake.emit('error', socketError(code))
      const error = (await outcome) as SefinTransportError
      expect(error).toBeInstanceOf(SefinTransportError)
      expect(error.kind).toBe('unreachable')
    },
  )

  it.each([
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EPROTO',
    'CERT_HAS_EXPIRED',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  ])('classifies the never-arrived code %s as unreachable', async code => {
    const h = harness()
    const outcome = failureOf(clientWith(h).send('GET', '/x'))
    h.fake.emit('error', socketError(code))
    expect(((await outcome) as SefinTransportError).kind).toBe('unreachable')
  })

  it.each(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'SOMETHING_NEW'])(
    'classifies %s as indeterminate',
    async code => {
      const h = harness()
      const outcome = failureOf(clientWith(h).send('POST', '/nfse', {}))
      h.fake.emit('error', socketError(code))
      const error = (await outcome) as SefinTransportError
      expect(error).toBeInstanceOf(SefinTransportError)
      expect(error.kind).toBe('indeterminate')
    },
  )

  it('classifies an error with no code at all as indeterminate', async () => {
    const h = harness()
    const outcome = failureOf(clientWith(h).send('GET', '/x'))
    h.fake.emit('error', new Error('boom'))
    expect(((await outcome) as SefinTransportError).kind).toBe('indeterminate')
  })

  it('classifies a lowercase code as indeterminate, not unreachable', async () => {
    const h = harness()
    const outcome = failureOf(clientWith(h).send('GET', '/x'))
    h.fake.emit('error', socketError('econnrefused'))
    expect(((await outcome) as SefinTransportError).kind).toBe('indeterminate')
  })

  it('names method and path in every classified failure', async () => {
    const h = harness()
    const outcome = failureOf(clientWith(h).send('HEAD', '/dps/DPS999'))
    h.fake.emit('error', socketError('ECONNREFUSED'))
    const message = ((await outcome) as Error).message
    expect(message).toContain('HEAD')
    expect(message).toContain('/dps/DPS999')
  })
})

describe('SefinClient secrets in errors (invariant)', () => {
  it('rejects unreachable, without the PEM, when the certificate cannot be loaded', async () => {
    const request = (() => {
      throw Object.assign(new Error(`bad key ${KEY_PEM}`), {
        code: 'ERR_OSSL_PEM_NO_START_LINE',
      })
    }) as unknown as typeof httpsRequest
    const error = (await failureOf(
      new SefinClient({
        environment: 'restricted',
        certificate: CERTIFICATE,
        request,
      }).send('POST', '/nfse', {}),
    )) as SefinTransportError
    expect(error).toBeInstanceOf(SefinTransportError)
    expect(error.kind).toBe('unreachable')
    expect(error.message).toContain('POST /nfse')
    expect(error.message).not.toContain('BEGIN')
  })

  it('never puts the PEM or the socket error text in the message', async () => {
    const leaky = `handshake failed with ${KEY_PEM} and ${CERT_PEM}`
    for (const code of ['ECONNREFUSED', 'ECONNRESET']) {
      const h = harness()
      const outcome = failureOf(clientWith(h).send('GET', '/nfse/ABC'))
      h.fake.emit('error', socketError(code, leaky))
      const message = ((await outcome) as Error).message
      expect(message).not.toContain('BEGIN')
      expect(message).not.toContain('QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=')
      expect(message).not.toContain('WllYV1ZVVFNSUVBPTk1MS0pJSEdGRURDQkE=')
    }
  })

  it('never puts the request body in the timeout message', async () => {
    const h = harness()
    const outcome = failureOf(
      clientWith(h).send('POST', '/nfse', { secret: BODY_SECRET }),
    )
    h.fake.emit('timeout')
    expect(((await outcome) as Error).message).not.toContain(BODY_SECRET)
  })

  it('never puts the request body in a socket error message', async () => {
    const h = harness()
    const outcome = failureOf(
      clientWith(h).send('POST', '/nfse', { secret: BODY_SECRET }),
    )
    h.fake.emit('error', socketError('ECONNRESET', BODY_SECRET))
    expect(((await outcome) as Error).message).not.toContain(BODY_SECRET)
  })
})
