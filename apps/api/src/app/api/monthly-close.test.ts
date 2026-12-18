import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccount, Money } from '@cashdeck/domain'
import { signInTestDevice, STATIC_TOKEN } from '@/app/api/sign-in.test-helpers'
import { getContainer, resetContainer } from '@/server/container'
import { GET as close } from '@/app/api/v1/home/company/close/route'

let session = ''
const TENANT = 'local'

function get(query = '', token = session) {
  return new Request(`http://localhost/api/v1/home/company/close${query}`, {
    headers: { authorization: `Bearer ${token}` },
  })
}

async function json(response: Response) {
  return { status: response.status, body: await response.json() }
}

beforeEach(async () => {
  vi.stubEnv('CASHDECK_API_TOKEN', STATIC_TOKEN)
  session = await signInTestDevice()
})

afterEach(() => {
  resetContainer()
  vi.unstubAllEnvs()
})

describe('monthly close route', () => {
  it('answers the plan for the month asked', async () => {
    const { deps } = getContainer()
    const company = await deps.entities.findByKind(TENANT, 'PJ')
    await deps.accounts.save(
      createAccount({
        id: 'pj-chk',
        tenantId: TENANT,
        entityId: company?.id ?? '',
        institutionId: 'bank',
        name: 'Checking',
        type: 'CHECKING',
        origin: 'MANUAL',
        balance: Money.of(250_000),
      }),
    )

    const found = await json(await close(get('?month=2026-11')))

    expect(found.status).toBe(200)
    expect(found.body.data).toMatchObject({
      competence: '2026-11',
      cash: { cents: 250_000, currency: 'BRL' },
      steps: [
        { order: 1, kind: 'PRO_LABORE' },
        { order: 2, kind: 'PROFIT_DISTRIBUTION' },
      ],
    })
  })

  it('defaults to a month when none is given', async () => {
    const found = await json(await close(get()))

    expect(found.status).toBe(200)
    expect(found.body.data.competence).toMatch(/^\d{4}-\d{2}$/)
  })

  it('rejects a month that is not YYYY-MM', async () => {
    for (const month of ['x', '2026-13', '2026-1']) {
      const invalid = await json(await close(get(`?month=${month}`)))

      expect([month, invalid.status, invalid.body.error.code]).toEqual([
        month,
        422,
        'VALIDATION_ERROR',
      ])
    }
  })

  it('refuses a request without the token', async () => {
    const denied = await close(
      new Request('http://localhost/api/v1/home/company/close'),
    )

    expect(denied.status).toBe(401)
  })
})
