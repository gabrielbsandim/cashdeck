import { gunzipSync, gzipSync } from 'node:zlib'
import QRCode from 'qrcode'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ProviderNotConfiguredError } from '@cashdeck/application'
import type { InvoiceDraft, IssuerFiscalProfile } from '@cashdeck/application'
import { ValidationError } from '@cashdeck/domain'
import type { SefinTarget } from '@/invoices/sefin/dps-draft'
import {
  SefinTransportError,
  sefinBaseUrl,
  type SefinClientConfig,
  type SefinMethod,
  type SefinResponse,
  type SefinService,
} from '@/invoices/sefin/sefin-client'
import {
  SefinNacionalIssuer,
  type SefinIssuerDeps,
} from '@/invoices/sefin/sefin-issuer'
import { UNREADABLE_REJECTION } from '@/invoices/sefin/sefin-response'
import {
  buildCertificateFixture,
  type CertificateFixture,
} from '../../../test/sefin/certificate-fixture'

const NOW = new Date('2026-12-10T13:45:20.000Z')
const APP_VERSION = 'cashdeck-1.0'
const PASSWORD = 'pw-secret-9137'
const MARKER = 'hostile-body-marker-8842'
const SCOPE = { tenantId: 'tenant-1', entityId: 'entity-1' }

const CNPJ = '11222333000181'
const LETTERS = '12ABC34501DE35'
const OTHER_CNPJ = '99888777000166'

const DPS_ID = `DPS3550308${'2'}${CNPJ}00001000000000000042`
const LETTER_DPS_ID = `DPS3550308${'2'}${LETTERS}00001000000000000042`

// 7 digit city, ambGer, tpInsc, 14 character CNPJ, then 27 digits: 50 characters.
function keyFor(cnpj: string): string {
  return `3550308${'2'}${'2'}${cnpj}${'0'.repeat(26)}1`
}
const KEY = keyFor(CNPJ)
const LETTER_KEY = keyFor(LETTERS)
const OTHER_KEY = keyFor(OTHER_CNPJ)

const FISCAL: IssuerFiscalProfile = {
  cnpj: CNPJ,
  municipalRegistration: '123456',
  cityCode: '3550308',
  cTribNac: '010101',
  nbs: '115022000',
  taxRegime: 'SIMPLES_NACIONAL',
  simplesRatePercent: 6.5,
}

function draft(overrides: Partial<InvoiceDraft> = {}): InvoiceDraft {
  return {
    tenantId: SCOPE.tenantId,
    entityId: SCOPE.entityId,
    clientName: 'Example Client Ltda',
    clientTaxId: '11.444.777/0001-61',
    serviceCode: '1.01',
    description: 'Software development services',
    amountCents: 1_250_050,
    currency: 'BRL',
    brlAmountCents: null,
    export: false,
    issRatePercent: 2,
    dps: { series: '1', number: 42 },
    competence: '2026-11',
    clientCountry: 'BR',
    fiscal: FISCAL,
    ...overrides,
  }
}

function pack(xml: string): string {
  return gzipSync(Buffer.from(xml, 'utf8')).toString('base64')
}

function nfseXml(key: string, number = '123'): string {
  return `<?xml version="1.0" encoding="UTF-8"?><NFSe xmlns="http://www.sped.fazenda.gov.br/nfse"><infNFSe Id="NFS${key}"><nNFSe>${number}</nNFSe><emit><xNome>SERVIÇOS EXEMPLO LTDA</xNome></emit></infNFSe></NFSe>`
}

function envelope(key: string, number = '123'): string {
  return JSON.stringify({
    chaveAcesso: key,
    nfseXmlGZipB64: pack(nfseXml(key, number)),
  })
}

const CANCELLED_EVENTS = JSON.stringify({
  eventos: [
    {
      arquivoXml: pack(
        '<evento><infEvento><e101101><xDesc>Cancelamento de NFS-e</xDesc></e101101></infEvento></evento>',
      ),
    },
  ],
})
const NO_EVENTS = JSON.stringify({ eventos: [] })

function rejection(...entries: Array<[string, string, string?]>): string {
  return JSON.stringify({
    erros: entries.map(([Codigo, Descricao, Complemento]) => ({
      Codigo,
      Descricao,
      ...(Complemento ? { Complemento } : {}),
    })),
  })
}

const res = (status: number, body = ''): SefinResponse => ({ status, body })
const transport = (kind: 'unreachable' | 'indeterminate' | 'timeout') =>
  new SefinTransportError(kind, 'POST', '/nfse', 'failed')

const HEAD_DPS = `sefin HEAD /dps/${DPS_ID.slice(3)}`
const GET_DPS = `sefin GET /dps/${DPS_ID.slice(3)}`
const POST_NFSE = 'sefin POST /nfse'
const getNfse = (key: string) => `sefin GET /nfse/${key}`
const postEvent = (key: string) => `sefin POST /nfse/${key}/eventos`
const events = (key: string) => `adn GET /NFSe/${key}/Eventos`

type Answer = SefinResponse | Error
type Recorded = {
  environment: string
  service: SefinService
  method: SefinMethod
  path: string
  json: unknown
}

// Routes are "<service> <method> <path>"; the last answer of a route repeats.
class FakeSefin {
  readonly calls: Recorded[] = []
  readonly configs: SefinClientConfig[] = []
  private readonly routes = new Map<string, Answer[]>()

  on(route: string, ...answers: Answer[]): this {
    this.routes.set(route, answers)
    return this
  }

  readonly client: NonNullable<SefinIssuerDeps['client']> = config => {
    this.configs.push(config)
    return {
      send: async (method, path, json) => {
        const service = config.service ?? 'sefin'
        this.calls.push({
          environment: config.environment,
          service,
          method,
          path,
          json,
        })
        const queue = this.routes.get(`${service} ${method} ${path}`)
        const answer = queue && (queue.length > 1 ? queue.shift() : queue[0])
        if (!answer) throw new Error(`unscripted ${service} ${method} ${path}`)
        if (answer instanceof Error) throw answer
        return answer
      },
    }
  }

  get routesCalled(): string[] {
    return this.calls.map(c => `${c.service} ${c.method} ${c.path}`)
  }

  count(route: string): number {
    return this.routesCalled.filter(called => called === route).length
  }
}

const fixtures = {} as Record<
  'main' | 'letters' | 'other' | 'noCnpj' | 'expired' | 'atNow' | 'afterNow',
  CertificateFixture
>

beforeAll(() => {
  const build = (commonName: string, notAfter?: Date) =>
    buildCertificateFixture({ commonName, password: PASSWORD, notAfter })
  fixtures.main = build(`EXAMPLE SERVICES LTDA:${CNPJ}`)
  fixtures.letters = build(`EXAMPLE SERVICES LTDA:${LETTERS}`)
  fixtures.other = build(`OTHER SERVICES LTDA:${OTHER_CNPJ}`)
  fixtures.noCnpj = build('EXAMPLE SERVICES LTDA')
  fixtures.expired = build(
    `EXAMPLE SERVICES LTDA:${CNPJ}`,
    new Date('2026-06-01T00:00:00.000Z'),
  )
  fixtures.atNow = build(`EXAMPLE SERVICES LTDA:${CNPJ}`, NOW)
  fixtures.afterNow = build(
    `EXAMPLE SERVICES LTDA:${CNPJ}`,
    new Date('2026-12-10T13:45:21.000Z'),
  )
}, 120_000)

afterEach(() => {
  vi.restoreAllMocks()
})

type Options = {
  fixture?: CertificateFixture
  environment?: SefinTarget
  credential?: string | null
  withReport?: boolean
}

function setup(options: Options = {}) {
  const fixture = options.fixture ?? fixtures.main
  const sefin = new FakeSefin()
  const report = vi.fn()
  const asked: Array<{ name: string; scope: unknown }> = []
  const credential =
    options.credential === undefined
      ? JSON.stringify({
          base64: fixture.pfxBase64,
          password: fixture.password,
        })
      : options.credential
  const deps: SefinIssuerDeps = {
    credentials: {
      get: async (name: string, scope?: unknown) => {
        asked.push({ name, scope })
        return name === 'NFSE_CERTIFICATE' ? credential : null
      },
    },
    environment: options.environment ?? 'restricted',
    appVersion: APP_VERSION,
    now: () => NOW,
    client: sefin.client,
    sleep: async () => undefined,
    ...(options.withReport === false ? {} : { report }),
  }
  return { issuer: new SefinNacionalIssuer(deps), sefin, report, asked }
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  return null
}

function dpsXmlOf(json: unknown): string {
  const payload = (json as { dpsXmlGZipB64: string }).dpsXmlGZipB64
  return gunzipSync(Buffer.from(payload, 'base64')).toString('utf8')
}

function eventXmlOf(json: unknown): string {
  const payload = (json as { pedidoRegistroEventoXmlGZipB64: string })
    .pedidoRegistroEventoXmlGZipB64
  return gunzipSync(Buffer.from(payload, 'base64')).toString('utf8')
}

describe('SefinNacionalIssuer identity', () => {
  it('is the sefin issuer and numbers by DPS', () => {
    const { issuer } = setup()
    expect(issuer.id).toBe('sefin')
    expect(issuer.numbering).toBe('DPS')
  })

  it('validates a draft that has no number yet, sending nothing', () => {
    const { issuer, sefin } = setup()
    const unnumbered = { dps: null }
    expect(() => issuer.validate(draft(unnumbered))).not.toThrow()
    expect(() =>
      issuer.validate(draft({ ...unnumbered, clientTaxId: '123' })),
    ).toThrow(ValidationError)
    expect(sefin.calls).toHaveLength(0)
  })
})

describe('certificate resolution', () => {
  it('asks for NFSE_CERTIFICATE under the draft scope', async () => {
    const { issuer, sefin, asked } = setup()
    sefin.on(HEAD_DPS, res(404)).on(POST_NFSE, res(201, envelope(KEY)))
    await issuer.issue(draft(), 'invoice:1')
    expect(asked[0]).toEqual({ name: 'NFSE_CERTIFICATE', scope: SCOPE })
  })

  it('throws ProviderNotConfiguredError when there is no certificate', async () => {
    const { issuer, sefin } = setup({ credential: null })
    expect(await failureOf(issuer.issue(draft(), 'invoice:1'))).toBeInstanceOf(
      ProviderNotConfiguredError,
    )
    expect(sefin.calls).toHaveLength(0)
  })

  it('throws ValidationError for a credential that is not JSON, without echoing it', async () => {
    const { issuer, sefin } = setup({ credential: `not json ${MARKER}` })
    const error = await failureOf(issuer.issue(draft(), 'invoice:1'))
    expect(error).toBeInstanceOf(ValidationError)
    expect((error as Error).message).not.toContain(MARKER)
    expect(sefin.calls).toHaveLength(0)
  })

  it('throws ValidationError for a wrong password, without echoing it', async () => {
    const wrong = 'wrong-password-5c5c'
    const { issuer, sefin } = setup({
      credential: JSON.stringify({
        base64: fixtures.main?.pfxBase64,
        password: wrong,
      }),
    })
    const error = await failureOf(issuer.issue(draft(), 'invoice:1'))
    expect(error).toBeInstanceOf(ValidationError)
    expect((error as Error).message).not.toContain(wrong)
    expect((error as Error).message).not.toContain(PASSWORD)
    expect(sefin.calls).toHaveLength(0)
  })
})

describe('criterion 1: issue compares the certificate CNPJ with the issuer CNPJ', () => {
  it('refuses a certificate of another CNPJ with zero client calls', async () => {
    const { issuer, sefin } = setup({ fixture: fixtures.other })
    expect(await failureOf(issuer.issue(draft(), 'invoice:1'))).toBeInstanceOf(
      ValidationError,
    )
    expect(sefin.calls).toHaveLength(0)
  })

  it('refuses a certificate with no CNPJ with zero client calls', async () => {
    const { issuer, sefin } = setup({ fixture: fixtures.noCnpj })
    expect(await failureOf(issuer.issue(draft(), 'invoice:1'))).toBeInstanceOf(
      ValidationError,
    )
    expect(sefin.calls).toHaveLength(0)
  })

  it('refuses a draft without the fiscal profile with zero client calls', async () => {
    const { issuer, sefin } = setup()
    const error = await failureOf(
      issuer.issue(draft({ fiscal: null }), 'invoice:1'),
    )
    expect(error).toBeInstanceOf(ValidationError)
    expect(sefin.calls).toHaveLength(0)
  })

  it('refuses a digits CNPJ on the draft against a letters certificate', async () => {
    const { issuer, sefin } = setup({ fixture: fixtures.letters })
    expect(await failureOf(issuer.issue(draft(), 'invoice:1'))).toBeInstanceOf(
      ValidationError,
    )
    expect(sefin.calls).toHaveLength(0)
  })

  it('accepts a masked CNPJ on the draft that matches the certificate', async () => {
    const { issuer, sefin } = setup()
    sefin.on(HEAD_DPS, res(404)).on(POST_NFSE, res(201, envelope(KEY)))
    const issued = await issuer.issue(
      draft({ fiscal: { ...FISCAL, cnpj: '11.222.333/0001-81' } }),
      'invoice:1',
    )
    expect(issued.status).toBe('ISSUED')
  })

  it('issues for a CNPJ with letters end to end', async () => {
    const { issuer, sefin } = setup({ fixture: fixtures.letters })
    sefin
      .on(`sefin HEAD /dps/${LETTER_DPS_ID.slice(3)}`, res(404))
      .on(POST_NFSE, res(201, envelope(LETTER_KEY)))
    const issued = await issuer.issue(
      draft({ fiscal: { ...FISCAL, cnpj: LETTERS } }),
      'invoice:1',
    )
    expect(issued).toMatchObject({ status: 'ISSUED', externalId: LETTER_KEY })
    const xml = dpsXmlOf(sefin.calls[1]?.json)
    expect(xml).toContain(`Id="${LETTER_DPS_ID}"`)
    expect(xml).toContain(`<CNPJ>${LETTERS}</CNPJ>`)
  })
})

describe('criterion 2: issue sends the signed DPS once the id is free', () => {
  it('HEADs the DPS id, then POSTs the payload and returns ISSUED', async () => {
    const { issuer, sefin } = setup()
    sefin.on(HEAD_DPS, res(404)).on(POST_NFSE, res(201, envelope(KEY, '777')))
    const issued = await issuer.issue(draft(), 'invoice:1')
    expect(sefin.routesCalled).toEqual([HEAD_DPS, POST_NFSE])
    expect(issued).toMatchObject({
      status: 'ISSUED',
      externalId: KEY,
      number: '777',
      xmlUrl: `${sefinBaseUrl('restricted', 'sefin')}/nfse/${KEY}`,
      pdfUrl: null,
    })
  })

  it('posts only dpsXmlGZipB64, the gzip of the signed DPS', async () => {
    const { issuer, sefin } = setup()
    sefin.on(HEAD_DPS, res(404)).on(POST_NFSE, res(200, envelope(KEY)))
    await issuer.issue(draft(), 'invoice:1')
    const json = sefin.calls[1]?.json
    expect(Object.keys(json as object)).toEqual(['dpsXmlGZipB64'])
    const xml = dpsXmlOf(json)
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?><DPS')).toBe(
      true,
    )
    expect(xml).toContain(`Id="${DPS_ID}"`)
    expect(xml).toContain('<Signature')
    expect(xml).toContain(fixtures.main?.certificateBase64)
  })

  it('presents the certificate key pair to the client', async () => {
    const { issuer, sefin } = setup()
    sefin.on(HEAD_DPS, res(404)).on(POST_NFSE, res(200, envelope(KEY)))
    await issuer.issue(draft(), 'invoice:1')
    const config = sefin.configs[0]
    expect(config?.certificate.cert).toContain('BEGIN CERTIFICATE')
    expect(config?.certificate.key).toMatch(/BEGIN (RSA )?PRIVATE KEY/)
  })
})

describe('criterion 14: environment', () => {
  it('uses the restricted environment and tpAmb 2', async () => {
    const { issuer, sefin } = setup({ environment: 'restricted' })
    sefin.on(HEAD_DPS, res(404)).on(POST_NFSE, res(200, envelope(KEY)))
    await issuer.issue(draft(), 'invoice:1')
    expect(sefin.configs.every(c => c.environment === 'restricted')).toBe(true)
    expect(dpsXmlOf(sefin.calls[1]?.json)).toContain('<tpAmb>2</tpAmb>')
  })

  it('uses production, tpAmb 1 and the production xml url', async () => {
    const { issuer, sefin } = setup({ environment: 'production' })
    sefin.on(HEAD_DPS, res(404)).on(POST_NFSE, res(200, envelope(KEY)))
    const issued = await issuer.issue(draft(), 'invoice:1')
    expect(sefin.configs.every(c => c.environment === 'production')).toBe(true)
    expect(dpsXmlOf(sefin.calls[1]?.json)).toContain('<tpAmb>1</tpAmb>')
    expect(issued.xmlUrl).toBe(`https://sefin.nfse.gov.br/v2/nfse/${KEY}`)
  })

  it('keeps the restricted xml url under /SefinNacional', async () => {
    const { issuer, sefin } = setup({ environment: 'restricted' })
    sefin.on(HEAD_DPS, res(404)).on(POST_NFSE, res(200, envelope(KEY)))
    const issued = await issuer.issue(draft(), 'invoice:1')
    expect(issued.xmlUrl).toBe(
      `https://sefin.producaorestrita.nfse.gov.br/SefinNacional/nfse/${KEY}`,
    )
  })

  it('reaches the adn with the same environment', async () => {
    const { issuer, sefin } = setup({ environment: 'production' })
    sefin
      .on(getNfse(KEY), res(200, envelope(KEY)))
      .on(events(KEY), res(200, NO_EVENTS))
    await issuer.get(KEY, SCOPE)
    const adn = sefin.configs.find(c => c.service === 'adn')
    expect(adn?.environment).toBe('production')
  })
})

describe('criterion 3: issue finds the DPS already at the Sefin', () => {
  it('does not POST when HEAD answers 200 and returns what GET /dps reads', async () => {
    const { issuer, sefin } = setup()
    sefin.on(HEAD_DPS, res(200)).on(GET_DPS, res(200, envelope(KEY, '55')))
    const issued = await issuer.issue(draft(), 'invoice:1')
    expect(sefin.count(POST_NFSE)).toBe(0)
    expect(sefin.routesCalled.slice(0, 2)).toEqual([HEAD_DPS, GET_DPS])
    expect(issued).toMatchObject({
      status: 'ISSUED',
      externalId: KEY,
      number: '55',
    })
  })

  it('answers PROCESSING when HEAD is 200 but GET /dps is still 404', async () => {
    const { issuer, sefin } = setup()
    sefin.on(HEAD_DPS, res(200)).on(GET_DPS, res(404))
    const issued = await issuer.issue(draft(), 'invoice:1')
    expect(sefin.count(POST_NFSE)).toBe(0)
    expect(issued).toMatchObject({
      status: 'PROCESSING',
      externalId: DPS_ID,
      number: null,
    })
  })
})

describe('criterion 4: issue cannot tell whether the DPS exists', () => {
  it.each([500, 403, 204, 302])(
    'throws before sending when HEAD answers %i',
    async status => {
      const { issuer, sefin, report } = setup()
      sefin.on(HEAD_DPS, res(status, MARKER))
      await expect(issuer.issue(draft(), 'invoice:1')).rejects.toThrow()
      expect(sefin.count(POST_NFSE)).toBe(0)
      expect(report).toHaveBeenCalledTimes(1)
      expect(report.mock.calls[0]?.[1]).toContain(DPS_ID.slice(3))
    },
  )

  it.each(['timeout', 'indeterminate', 'unreachable'] as const)(
    'throws before sending when HEAD fails with a %s transport error',
    async kind => {
      const { issuer, sefin, report } = setup()
      sefin.on(HEAD_DPS, transport(kind))
      await expect(issuer.issue(draft(), 'invoice:1')).rejects.toThrow()
      expect(sefin.count(POST_NFSE)).toBe(0)
      expect(report).toHaveBeenCalledTimes(1)
      expect(report.mock.calls[0]?.[1]).toContain(DPS_ID.slice(3))
    },
  )
})

describe('criterion 5: issue is rejected by the Sefin', () => {
  const body = rejection(
    ['E0314', 'Invalid amount', 'vServ'],
    ['E0999', 'Another problem'],
  )

  it.each([400, 409, 422])(
    'confirms with HEAD after a %i and answers REJECTED with the reason',
    async status => {
      const { issuer, sefin } = setup()
      sefin.on(HEAD_DPS, res(404)).on(POST_NFSE, res(status, body))
      const issued = await issuer.issue(draft(), 'invoice:1')
      expect(sefin.routesCalled).toEqual([HEAD_DPS, POST_NFSE, HEAD_DPS])
      expect(issued).toMatchObject({
        status: 'REJECTED',
        externalId: DPS_ID,
        number: null,
        rejection: {
          code: 'E0314',
          message: 'E0314: Invalid amount: vServ; E0999: Another problem',
        },
      })
    },
  )

  it('recovers when the confirming HEAD finds the DPS', async () => {
    const { issuer, sefin } = setup()
    sefin
      .on(HEAD_DPS, res(404), res(200))
      .on(POST_NFSE, res(400, body))
      .on(GET_DPS, res(200, envelope(KEY)))
    const issued = await issuer.issue(draft(), 'invoice:1')
    expect(sefin.count(POST_NFSE)).toBe(1)
    expect(issued).toMatchObject({ status: 'ISSUED', externalId: KEY })
  })

  it.each([
    ['a transport failure', transport('timeout')],
    ['a 500', res(500)],
  ])(
    'answers PROCESSING with the reason when the confirming HEAD fails with %s',
    async (_name, answer) => {
      const { issuer, sefin } = setup()
      sefin.on(HEAD_DPS, res(404), answer).on(POST_NFSE, res(400, body))
      const issued = await issuer.issue(draft(), 'invoice:1')
      expect(issued).toMatchObject({
        status: 'PROCESSING',
        externalId: DPS_ID,
        number: null,
        rejection: { code: 'E0314' },
      })
      expect(sefin.count(POST_NFSE)).toBe(1)
    },
  )

  it.each(['E1229', 'E0008'])(
    'ends %s as REJECTED, with no duplicate list',
    async code => {
      const { issuer, sefin } = setup()
      sefin
        .on(HEAD_DPS, res(404))
        .on(POST_NFSE, res(400, rejection([code, 'Duplicate DPS'])))
      const issued = await issuer.issue(draft(), 'invoice:1')
      expect(issued).toMatchObject({
        status: 'REJECTED',
        rejection: { code, message: `${code}: Duplicate DPS` },
      })
      expect(sefin.count(POST_NFSE)).toBe(1)
    },
  )

  it('reads a single erro object', async () => {
    const { issuer, sefin } = setup()
    sefin
      .on(HEAD_DPS, res(404))
      .on(
        POST_NFSE,
        res(
          400,
          JSON.stringify({ erro: { Codigo: 'E0001', Descricao: 'Only one' } }),
        ),
      )
    const issued = await issuer.issue(draft(), 'invoice:1')
    expect(issued.rejection).toEqual({
      code: 'E0001',
      message: 'E0001: Only one',
    })
  })

  it('keeps an unreadable rejection body out of the reason', async () => {
    const { issuer, sefin } = setup()
    sefin
      .on(HEAD_DPS, res(404))
      .on(POST_NFSE, res(400, `<html>${MARKER}</html>`))
    const issued = await issuer.issue(draft(), 'invoice:1')
    expect(issued.status).toBe('REJECTED')
    expect(issued.rejection?.code).toBe(UNREADABLE_REJECTION)
    expect(issued.rejection?.message).not.toContain(MARKER)
  })
})

describe('criterion 6: issue is answered late or not at all', () => {
  const failures: Array<[string, Answer]> = [
    ['a 5xx', res(503, MARKER)],
    ['a timeout', transport('timeout')],
    ['an indeterminate failure', transport('indeterminate')],
    ['a 2xx that cannot be read', res(200, `<html>${MARKER}</html>`)],
  ]

  it.each(failures)(
    'recovers through GET /dps when HEAD then finds the DPS (%s)',
    async (_name, answer) => {
      const { issuer, sefin } = setup()
      sefin
        .on(HEAD_DPS, res(404), res(200))
        .on(POST_NFSE, answer)
        .on(GET_DPS, res(200, envelope(KEY)))
      const issued = await issuer.issue(draft(), 'invoice:1')
      expect(sefin.count(POST_NFSE)).toBe(1)
      expect(issued).toMatchObject({ status: 'ISSUED', externalId: KEY })
    },
  )

  it.each(failures)(
    'throws when HEAD then says the DPS is not there (%s)',
    async (_name, answer) => {
      const { issuer, sefin } = setup()
      sefin.on(HEAD_DPS, res(404)).on(POST_NFSE, answer)
      await expect(issuer.issue(draft(), 'invoice:1')).rejects.toThrow()
      expect(sefin.count(POST_NFSE)).toBe(1)
    },
  )

  it.each(failures)(
    'answers PROCESSING and reports when HEAD fails too (%s)',
    async (_name, answer) => {
      const { issuer, sefin, report } = setup()
      sefin.on(HEAD_DPS, res(404), res(500, MARKER)).on(POST_NFSE, answer)
      const issued = await issuer.issue(draft(), 'invoice:1')
      expect(issued).toMatchObject({
        status: 'PROCESSING',
        externalId: DPS_ID,
        number: null,
      })
      expect(report).toHaveBeenCalled()
      expect(
        report.mock.calls.some(([, context]) =>
          String(context).includes(DPS_ID.slice(3)),
        ),
      ).toBe(true)
      expect(sefin.count(POST_NFSE)).toBe(1)
    },
  )

  it('answers PROCESSING when the confirming HEAD fails by transport', async () => {
    const { issuer, sefin, report } = setup()
    sefin.on(HEAD_DPS, res(404), transport('timeout')).on(POST_NFSE, res(503))
    const issued = await issuer.issue(draft(), 'invoice:1')
    expect(issued).toMatchObject({ status: 'PROCESSING', externalId: DPS_ID })
    expect(report).toHaveBeenCalled()
  })
})

describe('criterion 7: issue never reached the Sefin', () => {
  it('throws on an unreachable POST without asking again', async () => {
    const { issuer, sefin } = setup()
    sefin.on(HEAD_DPS, res(404)).on(POST_NFSE, transport('unreachable'))
    const error = await failureOf(issuer.issue(draft(), 'invoice:1'))
    expect(error).toBeInstanceOf(SefinTransportError)
    expect((error as SefinTransportError).kind).toBe('unreachable')
    expect(sefin.routesCalled).toEqual([HEAD_DPS, POST_NFSE])
  })
})

describe('criterion 8: get by DPS id', () => {
  it('answers PROCESSING with the same id when GET /dps is 404', async () => {
    const { issuer, sefin } = setup()
    sefin.on(GET_DPS, res(404))
    expect(await issuer.get(DPS_ID, SCOPE)).toMatchObject({
      status: 'PROCESSING',
      externalId: DPS_ID,
      number: null,
    })
  })

  it('answers ISSUED from the NFS-e in the answer', async () => {
    const { issuer, sefin } = setup()
    sefin.on(GET_DPS, res(200, envelope(KEY, '9')))
    expect(await issuer.get(DPS_ID, SCOPE)).toMatchObject({
      status: 'ISSUED',
      externalId: KEY,
      number: '9',
      xmlUrl: `${sefinBaseUrl('restricted', 'sefin')}/nfse/${KEY}`,
    })
  })

  it('reads the nota through GET /nfse when only the access key came', async () => {
    const { issuer, sefin } = setup()
    sefin
      .on(GET_DPS, res(200, JSON.stringify({ chaveAcesso: KEY })))
      .on(getNfse(KEY), res(200, envelope(KEY, '12')))
      .on(events(KEY), res(200, NO_EVENTS))
    const got = await issuer.get(DPS_ID, SCOPE)
    expect(sefin.routesCalled).toEqual([GET_DPS, getNfse(KEY), events(KEY)])
    expect(got).toMatchObject({
      status: 'ISSUED',
      externalId: KEY,
      number: '12',
    })
  })

  it('goes on to CANCELLED when the key-only answer names a cancelled nota', async () => {
    const { issuer, sefin } = setup()
    sefin
      .on(GET_DPS, res(200, JSON.stringify({ chaveAcesso: KEY })))
      .on(getNfse(KEY), res(200, envelope(KEY)))
      .on(events(KEY), res(200, CANCELLED_EVENTS))
    expect((await issuer.get(DPS_ID, SCOPE)).status).toBe('CANCELLED')
  })

  it.each([400, 500, 204])('throws on status %i', async status => {
    const { issuer, sefin } = setup()
    sefin.on(GET_DPS, res(status, MARKER))
    const error = await failureOf(issuer.get(DPS_ID, SCOPE))
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain(MARKER)
  })

  it('throws on a 2xx that is not a JSON object', async () => {
    const { issuer, sefin } = setup()
    sefin.on(GET_DPS, res(200, `<html>${MARKER}</html>`))
    const error = await failureOf(issuer.get(DPS_ID, SCOPE))
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain(MARKER)
  })

  it('asks for the certificate under the scope it was given', async () => {
    const { issuer, sefin, asked } = setup()
    sefin.on(GET_DPS, res(404))
    await issuer.get(DPS_ID, SCOPE)
    expect(asked[0]).toEqual({ name: 'NFSE_CERTIFICATE', scope: SCOPE })
  })

  it('accepts a DPS id with letters in the CNPJ', async () => {
    const { issuer, sefin } = setup({ fixture: fixtures.letters })
    sefin.on(`sefin GET /dps/${LETTER_DPS_ID.slice(3)}`, res(404))
    expect((await issuer.get(LETTER_DPS_ID, SCOPE)).externalId).toBe(
      LETTER_DPS_ID,
    )
  })
})

describe('criterion 9: get by access key', () => {
  it('answers ISSUED when the ADN lists no cancellation', async () => {
    const { issuer, sefin } = setup()
    sefin
      .on(getNfse(KEY), res(200, envelope(KEY, '31')))
      .on(events(KEY), res(200, NO_EVENTS))
    expect(await issuer.get(KEY, SCOPE)).toMatchObject({
      status: 'ISSUED',
      externalId: KEY,
      number: '31',
      xmlUrl: `${sefinBaseUrl('restricted', 'sefin')}/nfse/${KEY}`,
      pdfUrl: null,
    })
    expect(sefin.routesCalled).toEqual([getNfse(KEY), events(KEY)])
  })

  it('answers CANCELLED when the ADN lists a cancellation', async () => {
    const { issuer, sefin } = setup()
    sefin
      .on(getNfse(KEY), res(200, envelope(KEY)))
      .on(events(KEY), res(200, CANCELLED_EVENTS))
    expect((await issuer.get(KEY, SCOPE)).status).toBe('CANCELLED')
  })

  it('reads the events with the adn service of the same environment', async () => {
    const { issuer, sefin } = setup()
    sefin
      .on(getNfse(KEY), res(200, envelope(KEY)))
      .on(events(KEY), res(200, NO_EVENTS))
    await issuer.get(KEY, SCOPE)
    expect(sefin.calls[1]).toMatchObject({
      service: 'adn',
      environment: 'restricted',
      method: 'GET',
    })
  })

  it('answers ISSUED and reports when the ADN answers a failure status', async () => {
    const { issuer, sefin, report } = setup()
    sefin
      .on(getNfse(KEY), res(200, envelope(KEY)))
      .on(events(KEY), res(500, MARKER))
    expect((await issuer.get(KEY, SCOPE)).status).toBe('ISSUED')
    expect(report).toHaveBeenCalledTimes(1)
    expect(report.mock.calls[0]?.[1]).toContain(KEY)
  })

  it('answers ISSUED and reports when the ADN transport fails', async () => {
    const { issuer, sefin, report } = setup()
    sefin
      .on(getNfse(KEY), res(200, envelope(KEY)))
      .on(events(KEY), transport('timeout'))
    expect((await issuer.get(KEY, SCOPE)).status).toBe('ISSUED')
    expect(report).toHaveBeenCalledTimes(1)
    expect(report.mock.calls[0]?.[1]).toContain(KEY)
  })

  it.each([404, 500])('throws when GET /nfse answers %i', async status => {
    const { issuer, sefin } = setup()
    sefin.on(getNfse(KEY), res(status, MARKER))
    const error = await failureOf(issuer.get(KEY, SCOPE))
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain(MARKER)
    expect(sefin.count(events(KEY))).toBe(0)
  })

  it('reads a key with letters in the CNPJ', async () => {
    const { issuer, sefin } = setup({ fixture: fixtures.letters })
    sefin
      .on(getNfse(LETTER_KEY), res(200, envelope(LETTER_KEY)))
      .on(events(LETTER_KEY), res(200, NO_EVENTS))
    expect((await issuer.get(LETTER_KEY, SCOPE)).externalId).toBe(LETTER_KEY)
  })
})

describe('criterion 10: get refuses an id that is not Sefin', () => {
  it.each([
    ['a Notaas uuid', '3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b7c13'],
    ['an empty id', ''],
    ['a lowercase key', KEY.replace(/^(.{9})(.{14})/, '$1abc345678901de')],
    ['a 49 character key', KEY.slice(1)],
    ['a 51 character key', `${KEY}0`],
    ['a DPS id one character short', DPS_ID.slice(1)],
    ['a DPS id one character long', `${DPS_ID}0`],
    ['a lowercase dps prefix', `dps${DPS_ID.slice(3)}`],
    ['a path traversal', `../nfse/${KEY}`],
  ])('throws ValidationError for %s, with zero calls', async (_name, id) => {
    const { issuer, sefin } = setup()
    expect(await failureOf(issuer.get(id, SCOPE))).toBeInstanceOf(
      ValidationError,
    )
    expect(sefin.calls).toHaveLength(0)
  })
})

describe('criterion 11: cancel', () => {
  const REASON = 'Issued with the wrong amount'

  it('refuses a key of another CNPJ with zero calls', async () => {
    const { issuer, sefin } = setup()
    const error = await failureOf(issuer.cancel(OTHER_KEY, REASON, SCOPE))
    expect(error).toBeInstanceOf(ValidationError)
    expect(sefin.calls).toHaveLength(0)
  })

  it('refuses a Notaas id with zero calls', async () => {
    const { issuer, sefin } = setup()
    const error = await failureOf(
      issuer.cancel('3f2b8c1e-5d4a-4b7e-9c1d-2a6f8e0b7c13', REASON, SCOPE),
    )
    expect(error).toBeInstanceOf(ValidationError)
    expect(sefin.calls).toHaveLength(0)
  })

  it('refuses a DPS id, which has no nota to cancel yet', async () => {
    const { issuer, sefin } = setup()
    const error = await failureOf(issuer.cancel(DPS_ID, REASON, SCOPE))
    expect(error).toBeInstanceOf(ValidationError)
    expect(sefin.calls).toHaveLength(0)
  })

  it('refuses a reason that is too short without sending', async () => {
    const { issuer, sefin } = setup()
    const error = await failureOf(issuer.cancel(KEY, 'too short', SCOPE))
    expect(error).toBeInstanceOf(ValidationError)
    expect(sefin.count(postEvent(KEY))).toBe(0)
  })

  it('POSTs the gzip of the signed event and answers CANCELLED on 2xx', async () => {
    const { issuer, sefin } = setup()
    sefin.on(postEvent(KEY), res(200, '{}'))
    const cancelled = await issuer.cancel(KEY, REASON, SCOPE)
    expect(cancelled.status).toBe('CANCELLED')
    expect(cancelled.externalId).toBe(KEY)
    expect(sefin.routesCalled).toEqual([postEvent(KEY)])
    const json = sefin.calls[0]?.json
    expect(Object.keys(json as object)).toEqual([
      'pedidoRegistroEventoXmlGZipB64',
    ])
    const xml = eventXmlOf(json)
    expect(xml).toContain(`<chNFSe>${KEY}</chNFSe>`)
    expect(xml).toContain(`<CNPJAutor>${CNPJ}</CNPJAutor>`)
    expect(xml).toContain('<e101101>')
    expect(xml).toContain(`<xMotivo>${REASON}</xMotivo>`)
    expect(xml).toContain('<tpAmb>2</tpAmb>')
    expect(xml).toContain('<Signature')
  })

  it('carries a CNPJ with letters through the key, the certificate and the event', async () => {
    const { issuer, sefin } = setup({ fixture: fixtures.letters })
    sefin.on(postEvent(LETTER_KEY), res(200, '{}'))
    const cancelled = await issuer.cancel(LETTER_KEY, REASON, SCOPE)
    expect(cancelled.status).toBe('CANCELLED')
    expect(eventXmlOf(sefin.calls[0]?.json)).toContain(
      `<CNPJAutor>${LETTERS}</CNPJAutor>`,
    )
  })

  describe('when the POST fails', () => {
    const body = JSON.stringify({
      erros: [{ Codigo: 'E0840', Descricao: 'Event already registered' }],
      dados: MARKER,
    })

    it('answers CANCELLED after a 4xx when the ADN lists the cancellation', async () => {
      const { issuer, sefin } = setup()
      sefin
        .on(postEvent(KEY), res(400, body))
        .on(events(KEY), res(200, CANCELLED_EVENTS))
      expect((await issuer.cancel(KEY, REASON, SCOPE)).status).toBe('CANCELLED')
      expect(sefin.calls[1]).toMatchObject({ service: 'adn' })
    })

    it('throws ValidationError with the rejection text after a 4xx the ADN does not confirm', async () => {
      const { issuer, sefin } = setup()
      sefin
        .on(postEvent(KEY), res(400, body))
        .on(events(KEY), res(200, NO_EVENTS))
      const error = await failureOf(issuer.cancel(KEY, REASON, SCOPE))
      expect(error).toBeInstanceOf(ValidationError)
      expect((error as Error).message).toContain('Event already registered')
      expect((error as Error).message).not.toContain(MARKER)
    })

    it('answers CANCELLED after a 5xx when the ADN lists the cancellation', async () => {
      const { issuer, sefin } = setup()
      sefin
        .on(postEvent(KEY), res(503, MARKER))
        .on(events(KEY), res(200, CANCELLED_EVENTS))
      expect((await issuer.cancel(KEY, REASON, SCOPE)).status).toBe('CANCELLED')
    })

    it('throws after a 5xx the ADN does not confirm', async () => {
      const { issuer, sefin } = setup()
      sefin
        .on(postEvent(KEY), res(503, MARKER))
        .on(events(KEY), res(200, NO_EVENTS))
      const error = await failureOf(issuer.cancel(KEY, REASON, SCOPE))
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).not.toContain(MARKER)
    })

    it.each(['timeout', 'indeterminate'] as const)(
      'answers CANCELLED after a %s when the ADN lists the cancellation',
      async kind => {
        const { issuer, sefin } = setup()
        sefin
          .on(postEvent(KEY), transport(kind))
          .on(events(KEY), res(200, CANCELLED_EVENTS))
        expect((await issuer.cancel(KEY, REASON, SCOPE)).status).toBe(
          'CANCELLED',
        )
      },
    )

    it('throws after a timeout the ADN does not confirm', async () => {
      const { issuer, sefin } = setup()
      sefin
        .on(postEvent(KEY), transport('timeout'))
        .on(events(KEY), res(200, NO_EVENTS))
      await expect(issuer.cancel(KEY, REASON, SCOPE)).rejects.toThrow()
    })

    it('throws when the ADN check fails as well', async () => {
      const { issuer, sefin } = setup()
      sefin.on(postEvent(KEY), res(503)).on(events(KEY), res(500, MARKER))
      const error = await failureOf(issuer.cancel(KEY, REASON, SCOPE))
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).not.toContain(MARKER)
    })
  })
})

describe('criterion 12: download', () => {
  const sefinHost = 'sefin.producaorestrita.nfse.gov.br'
  const own = `${sefinBaseUrl('restricted', 'sefin')}/nfse/${KEY}`

  it('returns the UTF-8 bytes of the NFS-e xml from the sefin host', async () => {
    const { issuer, sefin } = setup()
    sefin.on(getNfse(KEY), res(200, envelope(KEY)))
    const bytes = await issuer.download(own, SCOPE)
    expect(new TextDecoder().decode(bytes)).toBe(nfseXml(KEY))
    expect(sefin.calls).toHaveLength(1)
    expect(sefin.calls[0]).toMatchObject({
      service: 'sefin',
      method: 'GET',
      path: `/nfse/${KEY}`,
    })
  })

  it('reaches an adn url through the adn service', async () => {
    const { issuer, sefin } = setup()
    const url = `${sefinBaseUrl('restricted', 'adn')}/NFSe/${KEY}`
    sefin.on(`adn GET /NFSe/${KEY}`, res(200, envelope(KEY)))
    const bytes = await issuer.download(url, SCOPE)
    expect(new TextDecoder().decode(bytes)).toBe(nfseXml(KEY))
    expect(sefin.calls[0]).toMatchObject({ service: 'adn' })
  })

  it('downloads a production url under /v2', async () => {
    const { issuer, sefin } = setup({ environment: 'production' })
    sefin.on(getNfse(KEY), res(200, envelope(KEY)))
    const bytes = await issuer.download(
      `https://sefin.nfse.gov.br/v2/nfse/${KEY}`,
      SCOPE,
    )
    expect(new TextDecoder().decode(bytes)).toBe(nfseXml(KEY))
    expect(sefin.calls).toHaveLength(1)
    expect(sefin.calls[0]).toMatchObject({
      service: 'sefin',
      method: 'GET',
      path: `/nfse/${KEY}`,
    })
  })

  it('still downloads a legacy production url stored under /SefinNacional', async () => {
    const { issuer, sefin } = setup({ environment: 'production' })
    sefin.on(getNfse(KEY), res(200, envelope(KEY)))
    const bytes = await issuer.download(
      `https://sefin.nfse.gov.br/SefinNacional/nfse/${KEY}`,
      SCOPE,
    )
    expect(new TextDecoder().decode(bytes)).toBe(nfseXml(KEY))
    expect(sefin.calls).toHaveLength(1)
    expect(sefin.calls[0]).toMatchObject({
      service: 'sefin',
      method: 'GET',
      path: `/nfse/${KEY}`,
    })
  })

  it.each([
    [
      'a path that merely starts with /v2',
      `https://sefin.nfse.gov.br/v2Evil/nfse/${KEY}`,
    ],
    [
      'a path that climbs out of /v2',
      `https://sefin.nfse.gov.br/v2/../other/${KEY}`,
    ],
    [
      'the legacy root on another port',
      `https://sefin.nfse.gov.br:8443/SefinNacional/nfse/${KEY}`,
    ],
    [
      'the legacy root on a lookalike host',
      `https://sefin.nfse.gov.br.evil.test/SefinNacional/nfse/${KEY}`,
    ],
    [
      'the adn root on the production sefin host',
      `https://sefin.nfse.gov.br/contribuintes/NFSe/${KEY}`,
    ],
    [
      'the restricted host while in production',
      `https://sefin.producaorestrita.nfse.gov.br/SefinNacional/nfse/${KEY}`,
    ],
  ])('refuses %s in production with zero calls', async (_name, url) => {
    const { issuer, sefin } = setup({ environment: 'production' })
    expect(await failureOf(issuer.download(url, SCOPE))).toBeInstanceOf(
      ValidationError,
    )
    expect(sefin.calls).toHaveLength(0)
  })

  it('never resolves a restricted invoice to /v2', async () => {
    const { issuer, sefin } = setup({ environment: 'restricted' })
    expect(
      await failureOf(
        issuer.download(
          `https://sefin.producaorestrita.nfse.gov.br/v2/nfse/${KEY}`,
          SCOPE,
        ),
      ),
    ).toBeInstanceOf(ValidationError)
    expect(
      await failureOf(
        issuer.download(`https://sefin.nfse.gov.br/v2/nfse/${KEY}`, SCOPE),
      ),
    ).toBeInstanceOf(ValidationError)
    expect(sefin.calls).toHaveLength(0)
  })

  it('accepts only the production hosts in production', async () => {
    const { issuer, sefin } = setup({ environment: 'production' })
    sefin.on(getNfse(KEY), res(200, envelope(KEY)))
    await issuer.download(
      `${sefinBaseUrl('production', 'sefin')}/nfse/${KEY}`,
      SCOPE,
    )
    expect(sefin.calls).toHaveLength(1)
    expect(await failureOf(issuer.download(own, SCOPE))).toBeInstanceOf(
      ValidationError,
    )
    expect(sefin.calls).toHaveLength(1)
  })

  it.each([
    ['plain http', `http://${sefinHost}/SefinNacional/nfse/${KEY}`],
    [
      'the production host while restricted',
      `https://sefin.nfse.gov.br/SefinNacional/nfse/${KEY}`,
    ],
    [
      'a host that only starts with the sefin host',
      `https://${sefinHost}.evil.test/SefinNacional/nfse/${KEY}`,
    ],
    [
      'userinfo that names the sefin host',
      `https://${sefinHost}@evil.test/SefinNacional/nfse/${KEY}`,
    ],
    ['another port', `https://${sefinHost}:8443/SefinNacional/nfse/${KEY}`],
    ['a path outside the service root', `https://${sefinHost}/other/${KEY}`],
    [
      'a path that merely starts with the root name',
      `https://${sefinHost}/SefinNacionalEvil/nfse/${KEY}`,
    ],
    [
      'a path that climbs out of the root',
      `https://${sefinHost}/SefinNacional/../other/${KEY}`,
    ],
    [
      'the adn root on the sefin host',
      `https://${sefinHost}/contribuintes/NFSe/${KEY}`,
    ],
    [
      'the sefin root on the adn host',
      `https://adn.producaorestrita.nfse.gov.br/SefinNacional/nfse/${KEY}`,
    ],
    ['the Notaas origin', 'https://platform.notaas.com.br/api/v1/x.xml'],
    ['text that is not a url', 'not a url'],
    ['an empty url', ''],
  ])('refuses %s with zero calls', async (_name, url) => {
    const { issuer, sefin } = setup()
    expect(await failureOf(issuer.download(url, SCOPE))).toBeInstanceOf(
      ValidationError,
    )
    expect(sefin.calls).toHaveLength(0)
  })

  it.each([404, 500])('throws when the answer is %i', async status => {
    const { issuer, sefin } = setup()
    sefin.on(getNfse(KEY), res(status, MARKER))
    const error = await failureOf(issuer.download(own, SCOPE))
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain(MARKER)
  })

  it('throws when a 2xx cannot be read as an NFS-e', async () => {
    const { issuer, sefin } = setup()
    sefin.on(getNfse(KEY), res(200, `<html>${MARKER}</html>`))
    const error = await failureOf(issuer.download(own, SCOPE))
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).not.toContain(MARKER)
  })
})

describe('criterion 13: check', () => {
  it('is ok for a certificate with a CNPJ that is still valid', async () => {
    const { issuer, sefin } = setup()
    expect(await issuer.check(SCOPE)).toEqual({ ok: true, message: null })
    expect(sefin.calls).toHaveLength(0)
  })

  it('is ok one second before the certificate expires', async () => {
    const { issuer } = setup({ fixture: fixtures.afterNow })
    expect((await issuer.check(SCOPE)).ok).toBe(true)
  })

  it('is not ok when the certificate expires exactly now', async () => {
    const { issuer } = setup({ fixture: fixtures.atNow })
    const check = await issuer.check(SCOPE)
    expect(check.ok).toBe(false)
    expect(check.message).toBeTruthy()
  })

  it('is not ok for an expired certificate, with a reason', async () => {
    const { issuer } = setup({ fixture: fixtures.expired })
    const check = await issuer.check(SCOPE)
    expect(check.ok).toBe(false)
    expect(check.message).toBeTruthy()
  })

  it('is not ok for a certificate with no CNPJ', async () => {
    const { issuer } = setup({ fixture: fixtures.noCnpj })
    const check = await issuer.check(SCOPE)
    expect(check.ok).toBe(false)
    expect(check.message).toBeTruthy()
  })

  it('is not ok, not configured, when the credential is missing', async () => {
    const { issuer } = setup({ credential: null })
    const check = await issuer.check(SCOPE)
    expect(check.ok).toBe(false)
    expect(check.message).toContain('not configured')
  })

  it('is not ok for a wrong password and never echoes it', async () => {
    const wrong = 'wrong-password-5c5c'
    const { issuer } = setup({
      credential: JSON.stringify({
        base64: fixtures.main?.pfxBase64,
        password: wrong,
      }),
    })
    const check = await issuer.check(SCOPE)
    expect(check.ok).toBe(false)
    expect(check.message).not.toContain(wrong)
    expect(check.message).not.toContain(PASSWORD)
  })
})

describe('invariants: reports and secrets', () => {
  it('reports every swallowed ADN failure with the access key', async () => {
    const { issuer, sefin, report } = setup()
    sefin
      .on(getNfse(KEY), res(200, envelope(KEY)))
      .on(events(KEY), res(500, MARKER))
    await issuer.get(KEY, SCOPE)
    const [error, context] = report.mock.calls[0] ?? []
    expect(String(context)).toContain(KEY)
    expect(String((error as Error)?.message ?? error)).not.toContain(MARKER)
  })

  it('never puts a Sefin body or the password in a thrown or reported message', async () => {
    type Scenario = (context: ReturnType<typeof setup>) => Promise<unknown>
    const scenarios: Scenario[] = [
      async ({ issuer, sefin }) => {
        sefin.on(HEAD_DPS, res(500, MARKER))
        return issuer.issue(draft(), 'invoice:1')
      },
      async ({ issuer, sefin }) => {
        sefin
          .on(HEAD_DPS, res(404), res(404))
          .on(POST_NFSE, res(200, `<html>${MARKER}</html>`))
        return issuer.issue(draft(), 'invoice:1')
      },
      async ({ issuer, sefin }) => {
        sefin
          .on(HEAD_DPS, res(404), res(500, MARKER))
          .on(POST_NFSE, res(502, MARKER))
        return issuer.issue(draft(), 'invoice:1')
      },
      async ({ issuer, sefin }) => {
        sefin.on(GET_DPS, res(500, MARKER))
        return issuer.get(DPS_ID, SCOPE)
      },
      async ({ issuer, sefin }) => {
        sefin.on(getNfse(KEY), res(200, `{"chaveAcesso":"${MARKER}"}`))
        return issuer.get(KEY, SCOPE)
      },
      async ({ issuer, sefin }) => {
        sefin
          .on(postEvent(KEY), res(500, MARKER))
          .on(events(KEY), res(500, MARKER))
        return issuer.cancel(KEY, 'Issued with the wrong amount', SCOPE)
      },
    ]
    for (const scenario of scenarios) {
      const context = setup()
      const outcome = await scenario(context).catch((error: unknown) => error)
      const texts = [
        outcome instanceof Error ? `${outcome.message} ${outcome.stack}` : '',
        ...context.report.mock.calls.map(([error, where]) =>
          [
            error instanceof Error
              ? `${error.message} ${error.stack}`
              : String(error),
            String(where),
          ].join(' '),
        ),
      ].join(' ')
      expect(texts).not.toContain(MARKER)
      expect(texts).not.toContain(PASSWORD)
    }
  })

  it('logs only the context and the message through the default report', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { issuer, sefin } = setup({ withReport: false })
    sefin
      .on(HEAD_DPS, res(404), res(500, MARKER))
      .on(POST_NFSE, res(503, MARKER))
    const issued = await issuer.issue(draft(), 'invoice:1')
    expect(issued.status).toBe('PROCESSING')
    expect(logged).toHaveBeenCalled()
    const text = logged.mock.calls
      .flat()
      .map(arg =>
        arg instanceof Error ? `${arg.message} ${arg.stack}` : String(arg),
      )
      .join(' ')
    expect(text).toContain(DPS_ID.slice(3))
    expect(text).not.toContain(MARKER)
    expect(text).not.toContain(PASSWORD)
  })
})

describe('defensive reads', () => {
  it.each([
    ['no access key', JSON.stringify({})],
    ['a key in an unknown format', JSON.stringify({ chaveAcesso: '../x' })],
  ])(
    'throws when GET /dps answers %s, with no further call',
    async (_name, body) => {
      const { issuer, sefin } = setup()
      sefin.on(GET_DPS, res(200, body))
      expect(await failureOf(issuer.get(DPS_ID, SCOPE))).toBeInstanceOf(Error)
      expect(sefin.calls).toHaveLength(1)
    },
  )

  it('throws when the NFS-e carries a key in an unknown format', async () => {
    const { issuer, sefin } = setup()
    const odd = JSON.stringify({
      chaveAcesso: 'not-a-key',
      nfseXmlGZipB64: pack(nfseXml('not-a-key')),
    })
    sefin.on(GET_DPS, res(200, odd))
    expect(await failureOf(issuer.get(DPS_ID, SCOPE))).toBeInstanceOf(Error)
  })

  it.each([
    ['null', 'null'],
    ['no password', JSON.stringify({ base64: 'AAAA' })],
  ])('refuses a credential with %s', async (_name, credential) => {
    const { issuer, sefin } = setup({ credential })
    expect(await failureOf(issuer.issue(draft(), 'invoice:1'))).toBeInstanceOf(
      ValidationError,
    )
    expect(sefin.calls).toHaveLength(0)
  })
})

describe('criterion 7: renderPdf', () => {
  const bytesOf = (xml: string) => new TextEncoder().encode(xml)
  const magic = (pdf: Uint8Array) => new TextDecoder().decode(pdf.slice(0, 4))

  it('returns a PDF out of the stored xml and never calls the sefin', async () => {
    const { issuer, sefin } = setup()
    const pdf = await issuer.renderPdf!(bytesOf(nfseXml(KEY)), {
      cancelled: false,
    })
    expect(magic(pdf)).toBe('%PDF')
    expect(sefin.calls).toHaveLength(0)
  })

  it('reports a QR it cannot draw and still returns the PDF', async () => {
    const { issuer, report } = setup()
    vi.spyOn(QRCode, 'toDataURL').mockRejectedValueOnce(new Error('qr broke'))
    const pdf = await issuer.renderPdf!(bytesOf(nfseXml(KEY)), {
      cancelled: false,
    })
    expect(magic(pdf)).toBe('%PDF')
    expect(report).toHaveBeenCalledWith(expect.any(Error), 'DANFSe QR code')
  })

  it('returns a PDF for a cancelled invoice with no network call either', async () => {
    const { issuer, sefin } = setup()
    const pdf = await issuer.renderPdf!(bytesOf(nfseXml(KEY)), {
      cancelled: true,
    })
    expect(magic(pdf)).toBe('%PDF')
    expect(sefin.calls).toHaveLength(0)
  })
})

describe('S1 behaviour 10: after reads the ADN distribution', () => {
  const lotBody = JSON.stringify({
    StatusProcessamento: 'DOCUMENTOS_LOCALIZADOS',
    LoteDFe: [
      {
        NSU: 41,
        ChaveAcesso: KEY,
        TipoDocumento: 'EVENTO',
        ArquivoXml: pack(
          `<evento><infEvento><pedRegEvento><infPedReg><chNFSe>${OTHER_KEY}</chNFSe><e101101/></infPedReg></pedRegEvento></infEvento></evento>`,
        ),
      },
    ],
  })
  const route = (nsu: number, cnpj = CNPJ) =>
    `adn GET /DFe/${nsu}?lote=true&cnpjConsulta=${cnpj}`

  it('sends GET /DFe/{nsu}?lote=true&cnpjConsulta={cnpj} on the adn service', async () => {
    const { issuer, sefin } = setup()
    sefin.on(route(40), res(200, lotBody))
    const result = await issuer.after(40, SCOPE, CNPJ)
    expect(sefin.routesCalled).toEqual([route(40)])
    expect(result).toEqual({
      lastNsu: 41,
      notes: [],
      cancelledKeys: [OTHER_KEY],
    })
  })

  it('uses the CNPJ of the certificate, letters included', async () => {
    const { issuer, sefin } = setup({ fixture: fixtures.letters })
    sefin.on(route(0, LETTERS), res(404, ''))
    const result = await issuer.after(0, SCOPE, LETTERS)
    expect(result).toEqual({ lastNsu: 0, notes: [], cancelledKeys: [] })
    expect(sefin.routesCalled).toEqual([route(0, LETTERS)])
  })

  it('asks for NFSE_CERTIFICATE under the scope', async () => {
    const { issuer, sefin, asked } = setup()
    sefin.on(route(3), res(404, ''))
    await issuer.after(3, SCOPE, CNPJ)
    expect(asked[0]).toEqual({ name: 'NFSE_CERTIFICATE', scope: SCOPE })
  })

  it('throws when the ADN rejects, naming the NSU', async () => {
    const { issuer, sefin } = setup()
    sefin.on(route(3), res(500, rejection(['E9999', 'Unavailable'])))
    const error = await failureOf(issuer.after(3, SCOPE, CNPJ))
    expect((error as Error).message).toContain('3')
    expect((error as Error).message).toContain('E9999')
  })

  it('reads again after a dropped connection and a momentary 503', async () => {
    const { issuer, sefin } = setup()
    const path = `/DFe/40?lote=true&cnpjConsulta=${CNPJ}`
    sefin.on(
      route(40),
      new SefinTransportError('indeterminate', 'GET', path, 'lost it'),
      res(503, ''),
      res(200, lotBody),
    )
    expect((await issuer.after(40, SCOPE, CNPJ)).lastNsu).toBe(41)
    expect(sefin.count(route(40))).toBe(3)
  })

  it('keeps the ADN reason, without the CNPJ, when it keeps refusing', async () => {
    const { issuer, sefin } = setup()
    sefin.on(route(3), res(503, rejection(['E9999', 'Unavailable'])))
    const error = (await failureOf(issuer.after(3, SCOPE, CNPJ))) as Error
    expect(error.message).toContain('after NSU 3 (503): E9999')
    expect(error.message).not.toContain(CNPJ)
    expect(sefin.count(route(3))).toBe(4)
  })

  it('surfaces the drop when the ADN stays down, and a timeout at once', async () => {
    const { issuer, sefin } = setup()
    const failure = (kind: 'indeterminate' | 'timeout') =>
      new SefinTransportError(kind, 'GET', '/DFe', kind)
    const down = failure('indeterminate')
    sefin.on(route(3), down)
    expect(await failureOf(issuer.after(3, SCOPE, CNPJ))).toBe(down)
    expect(sefin.count(route(3))).toBe(4)
    const late = failure('timeout')
    sefin.on(route(5), late)
    expect(await failureOf(issuer.after(5, SCOPE, CNPJ))).toBe(late)
    expect(sefin.count(route(5))).toBe(1)
  })

  it('throws ProviderNotConfiguredError with no certificate and no call', async () => {
    const { issuer, sefin } = setup({ credential: null })
    expect(await failureOf(issuer.after(3, SCOPE, CNPJ))).toBeInstanceOf(
      ProviderNotConfiguredError,
    )
    expect(sefin.calls).toHaveLength(0)
  })
})

describe('after with a certificate that carries no CNPJ', () => {
  it('refuses before calling the ADN', async () => {
    const { issuer, sefin } = setup({ fixture: fixtures.noCnpj })
    expect(await failureOf(issuer.after(3, SCOPE, CNPJ))).toBeInstanceOf(
      ValidationError,
    )
    expect(sefin.calls).toHaveLength(0)
  })
})

describe('after keeps to the company it was asked for', () => {
  const noteLot = (issuer: string) =>
    JSON.stringify({
      StatusProcessamento: 'DOCUMENTOS_LOCALIZADOS',
      LoteDFe: [
        {
          NSU: 9,
          ChaveAcesso: KEY,
          TipoDocumento: 'NFSE',
          ArquivoXml: pack(
            `<NFSe><infNFSe><nNFSe>12</nNFSe><emit><CNPJ>${issuer}</CNPJ></emit><DPS><infDPS><dhEmi>2026-11-03T10:00:00-03:00</dhEmi><dCompet>2026-11-01</dCompet><serv><cServ><cTribNac>010101</cTribNac><xDescServ>Software development</xDescServ></cServ></serv><valores><vServPrest><vServ>150.00</vServ></vServPrest></valores></infDPS></DPS></infNFSe></NFSe>`,
          ),
        },
      ],
    })

  it('returns the notes the certificate company issued', async () => {
    const { issuer, sefin } = setup()
    sefin.on(
      `adn GET /DFe/8?lote=true&cnpjConsulta=${CNPJ}`,
      res(200, noteLot(CNPJ)),
    )
    const lot = await issuer.after(8, SCOPE, CNPJ)
    expect(lot.notes.map(note => [note.accessKey, note.brlCents])).toEqual([
      [KEY, 15000],
    ])
  })

  it('accepts the company CNPJ masked', async () => {
    const { issuer, sefin } = setup()
    const masked = `${CNPJ.slice(0, 2)}.${CNPJ.slice(2, 5)}.${CNPJ.slice(5, 8)}/${CNPJ.slice(8, 12)}-${CNPJ.slice(12)}`
    sefin.on(`adn GET /DFe/8?lote=true&cnpjConsulta=${CNPJ}`, res(404, ''))
    expect((await issuer.after(8, SCOPE, masked)).lastNsu).toBe(8)
  })

  it('refuses a certificate of another company before calling the ADN', async () => {
    const { issuer, sefin } = setup({ fixture: fixtures.other })
    expect(await failureOf(issuer.after(8, SCOPE, CNPJ))).toBeInstanceOf(
      ValidationError,
    )
    expect(sefin.calls).toHaveLength(0)
  })
})
