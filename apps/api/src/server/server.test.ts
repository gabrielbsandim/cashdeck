import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeSecretVault } from '@cashdeck/application'
import {
  EnvelopeSecretVault,
  PrismaBillRepository,
} from '@cashdeck/infrastructure'
import {
  buildContainer,
  getContainer,
  resetContainer,
} from '@/server/container'
import { readEnv } from '@/server/env'
import { failuresIn, runCronJob } from '@/server/api/cron'
import { buildOpenApiDocument } from '@/server/api/openapi'
import { resolveTenant } from '@/server/api/tenant'

afterEach(() => {
  vi.unstubAllEnvs()
  resetContainer()
})

describe('env and tenant', () => {
  it('defaults the tenant', () => {
    expect(readEnv({}).CASHDECK_TENANT_ID).toBe('local')
    vi.stubEnv('CASHDECK_TENANT_ID', 'home')
    expect(resolveTenant(new Request('http://x'))).toBe('home')
  })
})

describe('nfse issuer env', () => {
  it('criterion 1: NFSE_ISSUER defaults to notaas, keeps sefin and refuses a typo', () => {
    expect(readEnv({}).NFSE_ISSUER).toBe('notaas')
    expect(readEnv({ NFSE_ISSUER: '' }).NFSE_ISSUER).toBe('notaas')
    expect(readEnv({ NFSE_ISSUER: 'sefin' }).NFSE_ISSUER).toBe('sefin')
    expect(readEnv({ NFSE_ISSUER: 'notaas' }).NFSE_ISSUER).toBe('notaas')
    expect(() => readEnv({ NFSE_ISSUER: 'foo' })).toThrow()
  })

  it('criterion 1: SEFIN_ENVIRONMENT defaults to restricted, keeps production and refuses a typo', () => {
    expect(readEnv({}).SEFIN_ENVIRONMENT).toBe('restricted')
    expect(readEnv({ SEFIN_ENVIRONMENT: '' }).SEFIN_ENVIRONMENT).toBe(
      'restricted',
    )
    expect(readEnv({ SEFIN_ENVIRONMENT: 'production' }).SEFIN_ENVIRONMENT).toBe(
      'production',
    )
    expect(() => readEnv({ SEFIN_ENVIRONMENT: 'prod' })).toThrow()
  })
})

describe('container', () => {
  it('criterion 7: builds both issuers and selects notaas by default', () => {
    const { deps } = buildContainer(readEnv({}))
    expect(deps.issuer.id).toBe('notaas')
    expect([...(deps.issuers?.keys() ?? [])]).toEqual(['notaas', 'sefin'])
    expect(deps.issuers?.get('notaas')?.id).toBe('notaas')
    expect(deps.issuers?.get('sefin')?.id).toBe('sefin')
  })

  it('criterion 7: NFSE_ISSUER=sefin selects the sefin issuer and keeps both in the map', () => {
    const { deps } = buildContainer(readEnv({ NFSE_ISSUER: 'sefin' }))
    expect(deps.issuer.id).toBe('sefin')
    expect([...(deps.issuers?.keys() ?? [])]).toEqual(['notaas', 'sefin'])
  })

  it('memoises the container and uses the envelope vault when keyed', async () => {
    expect(getContainer()).toBe(getContainer())
    const keyed = buildContainer(
      readEnv({ CASHDECK_MASTER_KEY: randomBytes(32).toString('base64') }),
    )
    expect(keyed.vault).toBeInstanceOf(EnvelopeSecretVault)
    expect(keyed.llm.name).toBe('fake')
  })

  it('switches to the Prisma repositories when a database is configured', () => {
    const offline = buildContainer(readEnv({}))
    expect(offline.deps.bills).not.toBeInstanceOf(PrismaBillRepository)
    const online = buildContainer(
      readEnv({ DATABASE_URL: 'postgresql://user:pass@localhost:5432/test' }),
    )
    expect(online.deps.bills).toBeInstanceOf(PrismaBillRepository)
  })

  it('refuses to keep data in memory on a deployed server', () => {
    const key = randomBytes(32).toString('base64')
    expect(() =>
      buildContainer(
        readEnv({ VERCEL_ENV: 'production', CASHDECK_MASTER_KEY: key }),
      ),
    ).toThrow('DATABASE_URL is required')
  })

  it('refuses the fake vault in production', () => {
    for (const env of [
      { NODE_ENV: 'production' },
      { VERCEL_ENV: 'production' },
    ]) {
      expect(() => buildContainer(readEnv(env))).toThrow(
        'CASHDECK_MASTER_KEY is required in production.',
      )
    }
    expect(buildContainer(readEnv({ NODE_ENV: 'test' })).vault).toBeInstanceOf(
      FakeSecretVault,
    )
  })
})

describe('runCronJob', () => {
  const request = (auth?: string) =>
    new Request('http://x/api/cron/job', {
      headers: auth ? { authorization: auth } : {},
    })

  it('refuses calls without the configured secret', async () => {
    expect(
      (await runCronJob(request('Bearer s'), 'job', async () => ({}))).status,
    ).toBe(401)
    vi.stubEnv('CRON_SECRET', 'secret')
    expect(
      (await runCronJob(request('Bearer wrong!'), 'job', async () => ({})))
        .status,
    ).toBe(401)
    expect((await runCronJob(request(), 'job', async () => ({}))).status).toBe(
      401,
    )
  })

  it('runs the job and reports failures', async () => {
    vi.stubEnv('CRON_SECRET', 'secret')
    const done = await runCronJob(
      request('Bearer secret'),
      'job',
      async () => ({ sent: 2 }),
    )
    expect((await done.json()).data).toMatchObject({ source: 'job', sent: 2 })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failed = await runCronJob(
      request('Bearer secret'),
      'job',
      async () => {
        throw new Error('boom')
      },
    )
    expect(failed.status).toBe(500)
  })

  it('raises one in-app alert per failing job and day', async () => {
    vi.stubEnv('CRON_SECRET', 'secret')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const boom = async () => {
      throw new Error('boom')
    }
    await runCronJob(request('Bearer secret'), 'capture', boom)
    await runCronJob(request('Bearer secret'), 'capture', boom)
    const { alertStore } = getContainer().deps
    const { items } = await alertStore.list('local', {}, { limit: 10 })
    expect(items).toEqual([
      expect.objectContaining({
        type: 'JOB_FAILED',
        data: { job: 'capture', error: 'Error: boom' },
      }),
    ])
  })

  it('raises the job alert with the count when a run leaves failures', async () => {
    vi.stubEnv('CRON_SECRET', 'secret')
    const partial = async () => ({
      drafts: [],
      poll: { checked: 3, failures: [{ id: 'i1' }, { id: 'i2' }] },
      failures: [{ id: 'm1' }],
    })
    const done = await runCronJob(request('Bearer secret'), 'invoices', partial)
    expect(done.status).toBe(200)
    await runCronJob(request('Bearer secret'), 'invoices', partial)
    await runCronJob(request('Bearer secret'), 'capture', async () => ({
      failures: [],
    }))
    const { alertStore } = getContainer().deps
    const { items } = await alertStore.list('local', {}, { limit: 10 })
    expect(items).toEqual([
      expect.objectContaining({
        type: 'JOB_FAILED',
        data: { job: 'invoices', failures: '3' },
      }),
    ])
  })

  it('logs why each listed item failed, since the alert only counts them', async () => {
    vi.stubEnv('CRON_SECRET', 'secret')
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await runCronJob(request('Bearer secret'), 'preview-sync', async () => ({
      railAccounts: {
        failures: [{ entityId: 'company', reason: 'Error: Inter 400' }],
      },
    }))
    await runCronJob(request('Bearer secret'), 'capture', async () => ({
      failures: [],
    }))
    expect(logged.mock.calls.map(call => String(call[0]))).toEqual([
      '[cron:preview-sync] 1 failed: [{"entityId":"company","reason":"Error: Inter 400"}]',
    ])
  })

  it('counts failures only where a job lists them', () => {
    expect(failuresIn(null)).toBe(0)
    expect(failuresIn([{ failures: [1] }])).toBe(0)
    expect(failuresIn({ failures: 'none', sent: 2 })).toBe(0)
    expect(failuresIn({ a: { b: { failures: [1, 2] } } })).toBe(2)
  })

  it('still answers when the alert cannot be raised', async () => {
    vi.stubEnv('CRON_SECRET', 'secret')
    vi.stubEnv('NODE_ENV', 'production')
    const logged = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)
    const failed = await runCronJob(
      request('Bearer secret'),
      'job',
      async () => {
        throw new Error('boom')
      },
    )
    expect(failed.status).toBe(500)
    expect(logged.mock.calls.map(call => String(call[0]))).toContain(
      '[cron:job:alert] Error: CASHDECK_MASTER_KEY is required in production.',
    )
  })
})

const API = fileURLToPath(new URL('../app/api', import.meta.url))
const V1 = join(API, 'v1')

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      return routeFiles(path)
    }
    return entry.name === 'route.ts' ? [path] : []
  })
}

describe('openapi', () => {
  it('describes every v1 route and method', () => {
    const document = buildOpenApiDocument()
    const operations = routeFiles(V1)
      .filter(file => !file.includes('/openapi/'))
      .flatMap(file => {
        const path = relative(V1, dirname(file)).replace(/\[(\w+)\]/g, '{$1}')
        const source = readFileSync(file, 'utf8')
        return [
          ...source.matchAll(
            /export (?:const|function|async function) (GET|POST|PUT|PATCH|DELETE)\b/g,
          ),
        ].map(([, method]) => `${String(method).toLowerCase()} /${path}`)
      })
      .sort()
    const documented = Object.entries(document.paths)
      .flatMap(([path, methods]) =>
        Object.keys(methods).map(method => `${method} ${path}`),
      )
      .sort()
    expect(documented).toEqual(operations)
    expect(operations.length).toBeGreaterThan(50)
  })
})

// Routes outside the bearer guard, each with its own proof of origin.
const UNGUARDED: Record<string, RegExp> = {
  'v1/health': /export function GET/,
  'v1/openapi': /export function GET/,
  'v1/capture/mailboxes/oauth/callback': /verifyState/,
}

describe('route guards', () => {
  it('guards every route with the token, a cron secret or a webhook proof', () => {
    const unguarded = routeFiles(API).filter(file => {
      const path = relative(API, dirname(file))
      const source = readFileSync(file, 'utf8')
      if (path.startsWith('cron/')) {
        return !source.includes('runCronJob(')
      }
      if (path.startsWith('webhooks/')) {
        return !/\b(webhookRoute|withdrawalRoute)\(/.test(source)
      }
      const exception = UNGUARDED[path]
      const guard = exception ?? /\broute(<[^>]*>)?\(/
      return !guard.test(source)
    })
    expect(unguarded).toEqual([])
  })
})

describe('long Sefin routes', () => {
  const ROUTES = [
    '@/app/api/v1/home/company/drafts/[invoiceId]/approve/route',
    '@/app/api/v1/home/company/unbilled/[transactionId]/invoice/route',
    '@/app/api/v1/invoices/[id]/xml/route',
    '@/app/api/v1/invoices/[id]/pdf/route',
    '@/app/api/v1/invoices/[id]/cancel/route',
  ]

  it.each(ROUTES)('criterion 8: %s declares maxDuration 300', async path => {
    const route = (await import(/* @vite-ignore */ path)) as {
      maxDuration?: number
    }
    expect(route.maxDuration).toBe(300)
  })
})
