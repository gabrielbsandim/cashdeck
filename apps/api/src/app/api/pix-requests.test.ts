import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccount, Money } from '@cashdeck/domain'
import { signInTestDevice, STATIC_TOKEN } from '@/app/api/sign-in.test-helpers'
import { buildOpenApiDocument } from '@/server/api/openapi'
import { getContainer, resetContainer } from '@/server/container'
import { POST as confirmAction } from '@/app/api/v1/chat/actions/[id]/confirm/route'
import { POST as createSession } from '@/app/api/v1/sessions/route'

const V1 = fileURLToPath(new URL('./v1', import.meta.url))
const HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]
const ALLOWED = new Set(['pix-requests/route.ts', 'pix-requests/[id]/route.ts'])
const STATIC_ONLY = new Set(['sessions/route.ts#POST'])
const USES_ROUTE = /(?<![\w.])route\s*(<[^>]*>)?\s*\(/

type Handler = (request: Request, context: unknown) => Promise<Response>

const pixRoute = (path: string) =>
  fileURLToPath(new URL(`./v1/pix-requests/${path}`, import.meta.url))

async function pixHandler(path: string, method: 'GET' | 'POST') {
  const exported = (await import(/* @vite-ignore */ pixRoute(path))) as Record<
    string,
    Handler
  >
  return exported[method] as Handler
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      return routeFiles(path)
    }
    return entry.name === 'route.ts' ? [path] : []
  })
}

const relativeName = (file: string) => relative(V1, file).split(sep).join('/')

const paramsOf = (name: string) =>
  Object.fromEntries(
    [...name.matchAll(/\[(\w+)\]/g)].map(match => [match[1], 'x']),
  )

let requestToken = ''
let fullToken = ''

const asJson = async (response: Response) => ({
  status: response.status,
  body: await response.json(),
})

function call(
  handler: Handler,
  token: string,
  options: { method?: string; id?: string; body?: unknown } = {},
) {
  const request = new Request('http://localhost/api/v1/pix-requests', {
    method: options.method ?? 'GET',
    headers: { authorization: `Bearer ${token}` },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  return handler(request, { params: Promise.resolve({ id: options.id ?? '' }) })
}

const ask = (overrides: Record<string, unknown> = {}) => ({
  clientId: 'req-00000001',
  handle: 'ana.souza',
  amountCents: 470500,
  entity: 'PJ',
  note: 'Monthly tax payment',
  ...overrides,
})

const post = async (token: string, body: unknown) =>
  asJson(
    await call(await pixHandler('route.ts', 'POST'), token, {
      method: 'POST',
      body,
    }),
  )

const read = async (token: string, id: string) =>
  asJson(await call(await pixHandler('[id]/route.ts', 'GET'), token, { id }))

const tenant = () => getContainer().env.CASHDECK_TENANT_ID

async function saveContact() {
  return getContainer().pixContacts.create(tenant(), {
    name: 'Ana Souza',
    pixKey: 'ana@example.com',
  })
}

// Personal CPF 52998224725 shows as ***.982.247-** in the directory.
async function savePersonalAccountAndOwner(taxId = '***.982.247-**') {
  const { deps } = getContainer()
  const bank = await deps.institutions.ensure({
    id: 'inst-ex',
    tenantId: tenant(),
    name: 'Banco Exemplo',
    manual: false,
  })
  await deps.accounts.save(
    createAccount({
      id: 'pf-ex',
      tenantId: tenant(),
      entityId: 'personal',
      institutionId: bank.id,
      name: 'Checking',
      type: 'CHECKING',
      origin: 'MANUAL',
      balance: Money.of(0),
    }),
  )
  vi.spyOn(deps.recipientDirectory, 'ownerOfKey').mockResolvedValue({
    name: 'Personal Holder',
    taxId,
    bank: 'Banco Exemplo',
  })
}

beforeEach(async () => {
  vi.stubEnv('CASHDECK_API_TOKEN', STATIC_TOKEN)
  requestToken = await signInTestDevice('REQUEST')
  fullToken = await signInTestDevice()
})

afterEach(() => {
  resetContainer()
  vi.unstubAllEnvs()
})

describe('a REQUEST session on the routes', () => {
  const files = routeFiles(V1).filter(file =>
    USES_ROUTE.test(readFileSync(file, 'utf8')),
  )

  it('walks the guarded routes, the sensitive ones included', () => {
    const names = files.map(relativeName)
    expect(names.length).toBeGreaterThan(50)
    expect(names).toEqual(
      expect.arrayContaining([
        'chat/actions/[id]/confirm/route.ts',
        'bills/[id]/pay/route.ts',
        'pix-transfers/route.ts',
        'sessions/current/route.ts',
        'pix-requests/route.ts',
        'pix-requests/[id]/route.ts',
      ]),
    )
  })

  it('gets 403 FORBIDDEN from every method of every guarded route but the two for Pix requests', async () => {
    const outcomes: Array<[string, number, string | undefined]> = []
    for (const file of files) {
      const name = relativeName(file)
      if (ALLOWED.has(name)) {
        continue
      }
      const exported = (await import(/* @vite-ignore */ file)) as Record<
        string,
        unknown
      >
      for (const method of HTTP_METHODS.filter(
        m => typeof exported[m] === 'function',
      )) {
        const request = new Request(`http://localhost/api/v1/${name}`, {
          method,
          headers: { authorization: `Bearer ${requestToken}` },
          body: ['GET', 'HEAD'].includes(method) ? undefined : '{}',
        })
        const response = await (exported[method] as Handler)(request, {
          params: Promise.resolve(paramsOf(name)),
        })
        const body = await response
          .clone()
          .json()
          .catch(() => ({}))
        outcomes.push([`${name}#${method}`, response.status, body?.error?.code])
      }
    }
    const refused = outcomes.filter(([key]) => !STATIC_ONLY.has(key))
    expect(refused.length).toBeGreaterThan(80)
    expect(refused.filter(([, status]) => status !== 403)).toEqual([])
    expect(refused.filter(([, , code]) => code !== 'FORBIDDEN')).toEqual([])
  }, 120_000)

  it('is refused by POST /sessions, which takes the static token only', async () => {
    const request = new Request('http://localhost/api/v1/sessions', {
      method: 'POST',
      headers: { authorization: `Bearer ${requestToken}` },
      body: JSON.stringify({ deviceName: 'Sneaky', platform: 'ANDROID' }),
    })
    const response = await asJson(await createSession(request))
    expect([response.status, response.body.error.code]).toEqual([
      401,
      'UNAUTHORIZED',
    ])
  })

  it('cannot confirm the card it asked for', async () => {
    await saveContact()
    const created = await post(requestToken, ask())
    const denied = await asJson(
      await call(confirmAction as Handler, requestToken, {
        method: 'POST',
        id: created.body.data.id,
        body: {},
      }),
    )
    expect([denied.status, denied.body.error.code]).toEqual([403, 'FORBIDDEN'])
    expect(
      (await read(requestToken, created.body.data.id)).body.data.status,
    ).toBe('PENDING')
  })
})

describe('pix request routes', () => {
  it('creates a PENDING card for a REQUEST session and nothing else', async () => {
    await saveContact()
    const created = await post(requestToken, ask())
    expect(created.status).toBe(201)
    expect(created.body.data).toMatchObject({
      status: 'PENDING',
      billStatus: null,
      amountCents: 470500,
      error: null,
    })
    expect(created.body.data.threadId).toEqual(expect.any(String))
    const { deps } = getContainer()
    expect((await deps.bills.list(tenant(), {}, { limit: 50 })).items).toEqual(
      [],
    )
    const alerts = (await deps.alertStore.list(tenant(), {}, { limit: 20 }))
      .items
    const pix = alerts.filter(alert => alert.type === 'PIX_REQUESTED')
    expect(pix).toHaveLength(1)
    expect(pix[0]?.data.threadId).toBe(created.body.data.threadId)
  })

  it('answers the same client id again with the same card and one alert', async () => {
    await saveContact()
    const first = await post(requestToken, ask())
    const again = await post(requestToken, ask())
    expect(again.status).toBe(201)
    expect(again.body.data).toEqual(first.body.data)
    const alerts = (
      await getContainer().deps.alertStore.list(tenant(), {}, { limit: 20 })
    ).items.filter(alert => alert.type === 'PIX_REQUESTED')
    expect(alerts).toHaveLength(1)
    const other = await post(requestToken, ask({ amountCents: 1 }))
    expect([other.status, other.body.error.code]).toEqual([409, 'CONFLICT'])
  })

  it('lets a FULL session create and read one too', async () => {
    await saveContact()
    const created = await post(fullToken, ask())
    expect(created.status).toBe(201)
    const got = await read(fullToken, created.body.data.id)
    expect(got.status).toBe(200)
    expect(got.body.data).toEqual(created.body.data)
  })

  it('reads the card, then shows it confirmed with the bill status', async () => {
    await saveContact()
    const created = await post(requestToken, ask())
    const id = created.body.data.id as string
    const confirmed = await asJson(
      await call(confirmAction as Handler, fullToken, {
        method: 'POST',
        id,
        body: {},
      }),
    )
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.data.status).toBe('CONFIRMED')
    const got = await read(requestToken, id)
    expect(got.status).toBe(200)
    expect(got.body.data.status).toBe('CONFIRMED')
    expect(got.body.data.billStatus).toEqual(expect.any(String))
    const bills = (
      await getContainer().deps.bills.list(tenant(), {}, { limit: 50 })
    ).items
    expect(bills).toHaveLength(1)
    expect(bills[0]?.status).toBe(got.body.data.billStatus)
  })

  it('hides the card from another session and from an unknown id', async () => {
    await saveContact()
    const created = await post(requestToken, ask())
    const other = await signInTestDevice('REQUEST')
    const foreign = await read(other, created.body.data.id)
    expect([foreign.status, foreign.body.error.code]).toEqual([
      404,
      'NOT_FOUND',
    ])
    expect((await read(requestToken, 'nothing')).status).toBe(404)
  })

  it('answers 404 for an unknown contact', async () => {
    const response = await post(requestToken, ask({ handle: 'nobody' }))
    expect([response.status, response.body.error.code]).toEqual([
      404,
      'NOT_FOUND',
    ])
  })

  it.each([
    ['a Pix key', { pixKey: 'ana@example.com' }],
    ['both a contact id and a handle', { contactId: 'c1' }],
    ['neither', { handle: undefined }],
    ['zero', { amountCents: 0 }],
    ['a negative amount', { amountCents: -5 }],
    ['a fractional amount', { amountCents: 10.5 }],
    ['too large an amount', { amountCents: 100_000_001 }],
  ])('answers 422 for %s', async (_name, patch) => {
    await saveContact()
    const response = await post(requestToken, ask(patch))
    expect([response.status, response.body.error.code]).toEqual([
      422,
      'VALIDATION_ERROR',
    ])
    const { deps } = getContainer()
    expect((await deps.bills.list(tenant(), {}, { limit: 50 })).items).toEqual(
      [],
    )
  })

  it('refuses a call without a session token', async () => {
    const response = await asJson(
      await call(await pixHandler('route.ts', 'POST'), '', {
        method: 'POST',
        body: ask(),
      }),
    )
    expect(response.status).toBe(401)
  })
})

describe('pix request routes with a purpose', () => {
  it('accepts a purpose from the company and shows it on the create and the read', async () => {
    await saveContact()
    await savePersonalAccountAndOwner()
    const created = await post(requestToken, ask({ purpose: 'PRO_LABORE' }))
    expect(created.status).toBe(201)
    expect(created.body.data.purpose).toBe('PRO_LABORE')
    const got = await read(requestToken, created.body.data.id)
    expect(got.body.data.purpose).toBe('PRO_LABORE')
  })

  it('answers 422 for a purpose with the personal entity, while the company is accepted', async () => {
    await saveContact()
    await savePersonalAccountAndOwner()
    const company = await post(
      requestToken,
      ask({ clientId: 'req-company01', purpose: 'PROFIT_DISTRIBUTION' }),
    )
    expect(company.status).toBe(201)
    const personal = await post(
      requestToken,
      ask({
        clientId: 'req-personal1',
        entity: 'PF',
        purpose: 'PROFIT_DISTRIBUTION',
      }),
    )
    expect([personal.status, personal.body.error.code]).toEqual([
      422,
      'VALIDATION_ERROR',
    ])
  })

  it('answers 422 when the receiver is not the personal entity, and stores no card', async () => {
    await saveContact()
    await savePersonalAccountAndOwner()
    const first = await post(
      requestToken,
      ask({ clientId: 'req-right0001', purpose: 'PRO_LABORE' }),
    )
    expect(first.status).toBe(201)
    vi.mocked(
      getContainer().deps.recipientDirectory.ownerOfKey,
    ).mockResolvedValue({
      name: 'Somebody Else',
      taxId: '***.456.789-**',
      bank: 'Banco Exemplo',
    })
    const wrong = await post(
      requestToken,
      ask({ clientId: 'req-wrong0001', purpose: 'PRO_LABORE' }),
    )
    expect([wrong.status, wrong.body.error.code]).toEqual([
      422,
      'VALIDATION_ERROR',
    ])
    expect(wrong.body.error.message).toMatch(/without a purpose/i)
    const alerts = (
      await getContainer().deps.alertStore.list(tenant(), {}, { limit: 20 })
    ).items.filter(alert => alert.type === 'PIX_REQUESTED')
    expect(alerts).toHaveLength(1)
  })

  it('answers 409 for the same client id with another purpose', async () => {
    await saveContact()
    await savePersonalAccountAndOwner()
    const first = await post(requestToken, ask({ purpose: 'PRO_LABORE' }))
    expect(first.status).toBe(201)
    const other = await post(
      requestToken,
      ask({ purpose: 'PROFIT_DISTRIBUTION' }),
    )
    expect([other.status, other.body.error.code]).toEqual([409, 'CONFLICT'])
    const without = await post(requestToken, ask())
    expect([without.status, without.body.error.code]).toEqual([409, 'CONFLICT'])
  })

  it('shows a null purpose on a request without one', async () => {
    await saveContact()
    const created = await post(requestToken, ask())
    expect(created.status).toBe(201)
    expect(created.body.data.purpose).toBeNull()
    expect(
      (await read(requestToken, created.body.data.id)).body.data.purpose,
    ).toBeNull()
  })
})

describe('the published contract', () => {
  it('documents both routes in the OpenAPI document', () => {
    const { paths } = buildOpenApiDocument() as {
      paths: Record<string, Record<string, unknown>>
    }
    expect(paths['/pix-requests']).toHaveProperty('post')
    expect(paths['/pix-requests/{id}']).toHaveProperty('get')
  })
})
