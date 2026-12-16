import {
  CASH_ACCOUNT_TYPES,
  createAccount,
  type FinancialEntity,
  Money,
  type RailId,
  routesThrough,
} from '@cashdeck/domain'
import { ProviderNotConfiguredError } from '@/errors/errors'
import { type Connection } from '@/ports/records'
import { type Deps } from '@/use-cases/deps'

export type RailAccountProvider = 'asaas' | 'inter'

export type RailAccount = {
  rail: RailId
  provider: RailAccountProvider
  institution: string
  logo: string | null
  color: string
}

// A payment rail that holds money is read like a bank: its connection goes
// through the Open Finance provider, which routes this item id to the rail.
// No Open Finance connector lists these rails, so their brands are pinned here.
export const RAIL_ACCOUNTS: readonly RailAccount[] = [
  {
    rail: 'ASAAS',
    provider: 'asaas',
    institution: 'Asaas',
    logo: 'https://www.asaas.com/staticboto/apple-touch-icon.png',
    color: '0030FF',
  },
  {
    rail: 'INTER_EMPRESAS',
    provider: 'inter',
    institution: 'Inter',
    logo: null,
    color: 'FF7A00',
  },
]

export const railAccountItemId = (
  provider: RailAccountProvider,
  entityId: string,
) => `${provider}:${entityId}`

export function railProviderOf(itemId: string): RailAccountProvider | null {
  const found = RAIL_ACCOUNTS.find(({ provider }) =>
    itemId.startsWith(`${provider}:`),
  )
  return found?.provider ?? null
}

export const isRailAccountItem = (itemId: string) =>
  railProviderOf(itemId) !== null

export const entityOfRailItem = (itemId: string) =>
  itemId.slice(itemId.indexOf(':') + 1)

type RailAccountDeps = Pick<
  Deps,
  | 'entities'
  | 'settings'
  | 'connections'
  | 'institutions'
  | 'accounts'
  | 'openFinance'
  | 'ids'
>

type SyncConnection = (
  tenantId: string,
  connectionId: string,
) => Promise<{ transactions: number }>

export function makeRailAccounts(
  deps: RailAccountDeps,
  syncConnection: SyncConnection,
) {
  async function connect(
    tenantId: string,
    entityId: string,
    rail: RailAccount,
  ) {
    const itemId = railAccountItemId(rail.provider, entityId)
    const institution = await deps.institutions.ensure({
      id: deps.ids.next(),
      tenantId,
      name: rail.institution,
      manual: false,
      imageUrl: rail.logo,
      primaryColor: rail.color,
    })
    const connection: Connection = {
      id: deps.ids.next(),
      tenantId,
      entityId,
      institutionId: institution.id,
      provider: rail.provider,
      itemId,
      status: 'UPDATED',
      lastSyncAt: null,
    }
    const offered = await deps.openFinance.listAccounts({
      provider: rail.provider,
      itemId,
    })
    await deps.connections.save(connection)
    // The rail is where bills are paid from, so it is the reserve unless the
    // user already chose one.
    const owned = await deps.accounts.listByEntity(tenantId, entityId)
    const reserve = owned.some(account => account.isReserve)
      ? undefined
      : offered.find(account => CASH_ACCOUNT_TYPES.includes(account.type))
    for (const account of offered) {
      await deps.accounts.save(
        createAccount({
          id: deps.ids.next(),
          tenantId,
          entityId,
          institutionId: institution.id,
          name: account.name,
          type: account.type,
          origin: 'CONNECTED',
          isReserve: account === reserve,
          balance: Money.of(account.balanceCents, account.currency),
          connectionId: connection.id,
          externalId: account.externalId,
          numberSuffix: account.numberSuffix ?? null,
        }),
      )
    }
    return connection
  }

  async function railsOf(tenantId: string, entity: FinancialEntity) {
    const settings = await deps.settings.get(tenantId, entity.id)
    // Unsaved settings enable every rail, so the route decides who uses it.
    return RAIL_ACCOUNTS.filter(
      ({ rail }) =>
        routesThrough(entity.kind, rail) &&
        settings.enabledRails.includes(rail),
    )
  }

  // Each entity that pays through a rail gets its account once; one without
  // rail credentials has nothing to read yet.
  async function connectionOf(
    tenantId: string,
    entityId: string,
    rail: RailAccount,
  ): Promise<Connection | null> {
    const existing = await deps.connections.findByItemId(
      tenantId,
      rail.provider,
      railAccountItemId(rail.provider, entityId),
    )
    if (existing) {
      return existing
    }
    return connect(tenantId, entityId, rail).catch((error: unknown) => {
      if (error instanceof ProviderNotConfiguredError) {
        return null
      }
      throw error
    })
  }

  async function syncRail(
    tenantId: string,
    entityId: string,
    rail: RailAccount,
  ) {
    const connection = await connectionOf(tenantId, entityId, rail)
    if (!connection) {
      return { accounts: 0, transactions: 0 }
    }
    const { transactions } = await syncConnection(tenantId, connection.id)
    return { accounts: 1, transactions }
  }

  async function sync(tenantId: string) {
    const failures: Array<{ entityId: string; reason: string }> = []
    let accounts = 0
    let transactions = 0
    const runs: Array<{ entityId: string; rail: RailAccount }> = []
    for (const entity of await deps.entities.list(tenantId)) {
      for (const rail of await railsOf(tenantId, entity)) {
        runs.push({ entityId: entity.id, rail })
      }
    }
    for (const { entityId, rail } of runs) {
      try {
        const synced = await syncRail(tenantId, entityId, rail)
        accounts += synced.accounts
        transactions += synced.transactions
      } catch (error) {
        failures.push({ entityId, reason: String(error) })
      }
    }
    return { accounts, transactions, failures }
  }

  return { sync }
}
