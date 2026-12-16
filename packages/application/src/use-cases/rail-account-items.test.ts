import { describe, expect, it } from 'vitest'
import { createAccount, Money } from '@cashdeck/domain'
import { ProviderNotConfiguredError } from '@/errors/errors'
import {
  type OpenFinanceConnection,
  type ProviderAccount,
  type ProviderItem,
} from '@/ports/providers'
import { fullDeps } from '@/testing/deps.test-helpers'
import { FakeOpenFinanceProvider } from '@/testing/providers'
import { TENANT } from '@/testing/scenario.test-helpers'
import { makeOpenFinance } from '@/use-cases/open-finance'
import {
  entityOfRailItem,
  isRailAccountItem,
  makeRailAccounts,
  RAIL_ACCOUNTS,
  railAccountItemId,
  railProviderOf,
} from '@/use-cases/rail-accounts'

const UUID = '3f2c0a4e-0000-4000-8000-000000000000'

describe('rail account helpers', () => {
  it('builds the item id from the provider and the entity', () => {
    expect(railAccountItemId('asaas', 'pf')).toBe('asaas:pf')
    expect(railAccountItemId('inter', 'pj')).toBe('inter:pj')
  })

  it('recognizes only the asaas and inter prefixes', () => {
    expect(isRailAccountItem('asaas:x')).toBe(true)
    expect(isRailAccountItem('inter:x')).toBe(true)
    expect(isRailAccountItem(UUID)).toBe(false)
    expect(isRailAccountItem('pluggy:x')).toBe(false)
    expect(isRailAccountItem('interx')).toBe(false)
  })

  it('names the provider of a rail item and null for any other', () => {
    expect(railProviderOf('asaas:x')).toBe('asaas')
    expect(railProviderOf('inter:x')).toBe('inter')
    expect(railProviderOf(UUID)).toBeNull()
    expect(entityOfRailItem('asaas:x')).toBe('x')
    expect(entityOfRailItem('inter:x')).toBe('x')
  })

  it('lists the asaas and the inter rail accounts', () => {
    expect(RAIL_ACCOUNTS).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rail: 'ASAAS',
          provider: 'asaas',
          institution: 'Asaas',
          logo: 'https://www.asaas.com/staticboto/apple-touch-icon.png',
          color: '0030FF',
        }),
        expect.objectContaining({
          rail: 'INTER_EMPRESAS',
          provider: 'inter',
          institution: 'Inter',
        }),
      ]),
    )
  })
})

const PF_ITEM = railAccountItemId('asaas', 'pf')
const PJ_ITEM = railAccountItemId('inter', 'pj')

const account = (
  externalId: string,
  name: string,
  balanceCents: number,
): ProviderAccount => ({
  externalId,
  name,
  type: 'CHECKING',
  balanceCents,
  currency: 'BRL',
})

function item(itemId: string, institutionName: string): ProviderItem {
  return { itemId, institutionName, status: 'UPDATED', lastUpdatedAt: null }
}

// Answers per item id, and refuses the Inter item when it has no credentials.
class RailFake extends FakeOpenFinanceProvider {
  interConfigured = true
  asked: string[] = []

  constructor() {
    super(
      [],
      [
        {
          externalId: 'asaas:ftn_1',
          accountExternalId: PF_ITEM,
          amountCents: 198_000,
          currency: 'BRL',
          bookedOn: '2026-10-08',
          description: 'Cobranca recebida',
        },
        {
          externalId: 'inter:tx_1',
          accountExternalId: PJ_ITEM,
          amountCents: 272_780,
          currency: 'BRL',
          bookedOn: '2026-10-08',
          description: 'Pix recebido',
        },
      ],
      [item(PF_ITEM, 'Asaas'), item(PJ_ITEM, 'Inter')],
    )
  }

  override async listAccounts(
    connection: OpenFinanceConnection,
  ): Promise<ProviderAccount[]> {
    this.asked.push(connection.itemId)
    if (connection.itemId !== PJ_ITEM) {
      return [account(PF_ITEM, 'Asaas', 199_700)]
    }
    if (!this.interConfigured) {
      throw new ProviderNotConfiguredError('Inter Empresas')
    }
    return [account(PJ_ITEM, 'Inter', 500_000)]
  }
}

function setup(enabledRails: Array<'ASAAS' | 'INTER_EMPRESAS'>) {
  const provider = new RailFake()
  const deps = fullDeps({ openFinance: provider, settings: { enabledRails } })
  const openFinance = makeOpenFinance(deps)
  return {
    provider,
    deps,
    railAccounts: makeRailAccounts(deps, openFinance.sync),
  }
}

describe('rail accounts for the company', () => {
  it('connects the company through Inter and the person through Asaas', async () => {
    const { deps, railAccounts } = setup(['ASAAS', 'INTER_EMPRESAS'])
    expect(await railAccounts.sync(TENANT)).toEqual({
      accounts: 2,
      transactions: 2,
      failures: [],
    })
    const connections = await deps.connections.list(TENANT)
    expect(connections).toHaveLength(2)
    const personOnly = setup(['ASAAS'])
    await personOnly.railAccounts.sync(TENANT)
    expect(
      (await personOnly.deps.connections.list(TENANT)).map(c => c.entityId),
    ).toEqual(['pf'])
    expect(connections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entityId: 'pj',
          provider: 'inter',
          itemId: 'inter:pj',
          status: 'UPDATED',
        }),
        expect.objectContaining({
          entityId: 'pf',
          provider: 'asaas',
          itemId: 'asaas:pf',
        }),
      ]),
    )
  })

  it('names the Inter institution and the connected balance', async () => {
    const { deps, railAccounts } = setup(['INTER_EMPRESAS'])
    await railAccounts.sync(TENANT)
    const [opened] = await deps.accounts.list(TENANT)
    expect(opened).toMatchObject({
      entityId: 'pj',
      name: 'Inter',
      origin: 'CONNECTED',
    })
    expect(opened?.balance.cents).toBe(500_000)
    const institution = await deps.institutions.findById(
      TENANT,
      opened?.institutionId as string,
    )
    expect(institution?.name).toBe('Inter')
    expect(await deps.transactions.all(TENANT, {})).toHaveLength(1)
  })

  it('makes the Inter account the reserve when the company has none', async () => {
    const { deps, railAccounts } = setup(['INTER_EMPRESAS'])
    await railAccounts.sync(TENANT)
    const [opened] = await deps.accounts.list(TENANT)
    expect(opened?.isReserve).toBe(true)
  })

  it('keeps the reserve the company already has', async () => {
    const { deps, railAccounts } = setup(['INTER_EMPRESAS'])
    await deps.accounts.save(
      createAccount({
        id: 'savings',
        tenantId: TENANT,
        entityId: 'pj',
        institutionId: 'bank',
        name: 'Savings',
        type: 'SAVINGS',
        origin: 'MANUAL',
        isReserve: true,
        balance: Money.zero(),
      }),
    )
    await railAccounts.sync(TENANT)
    const inter = (await deps.accounts.list(TENANT)).find(
      candidate => candidate.name === 'Inter',
    )
    expect(inter).toMatchObject({ isReserve: false })
  })

  it('waits quietly for the Inter credentials', async () => {
    const { provider, deps, railAccounts } = setup(['INTER_EMPRESAS'])
    provider.interConfigured = false
    const synced = await railAccounts.sync(TENANT)
    expect(provider.asked).toEqual([PJ_ITEM])
    expect(synced).toEqual({
      accounts: 0,
      transactions: 0,
      failures: [],
    })
    expect(await deps.connections.list(TENANT)).toEqual([])
  })

  it('reports a failed Inter sync instead of hiding it', async () => {
    const { provider, railAccounts } = setup(['INTER_EMPRESAS'])
    provider.listTransactions = async () => {
      throw new Error('statement down')
    }
    expect(await railAccounts.sync(TENANT)).toEqual({
      accounts: 0,
      transactions: 0,
      failures: [{ entityId: 'pj', reason: 'Error: statement down' }],
    })
  })
})
