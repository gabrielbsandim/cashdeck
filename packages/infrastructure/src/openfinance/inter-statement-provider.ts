import {
  entityOfRailItem,
  NotFoundError,
  type OpenFinanceConnection,
  type OpenFinanceProvider,
  type ProviderAccount,
  type ProviderItem,
  type ProviderTransaction,
  railProviderOf,
} from '@cashdeck/application'
import { type Credentials } from '@/credentials/credential-resolver'
import { retryRead, type Sleep } from '@/http/retry-read'
import {
  bodySummary,
  isSuccess,
  ProviderHttpError,
  readJson,
  toCents,
} from '@/http/transport'
import { BankClients } from '@/rails/bank-client'
import { type InterClient, interClient } from '@/rails/inter-empresas-rail'

const PROVIDER = 'Inter'
// Statement ids are Inter's own, so they are kept apart from the bank feeds'.
export const INTER_ID_PREFIX = 'inter:'
// Inter refuses a statement range of 90 days or more between its two dates.
const MAX_WINDOW_DAYS = 89
const PAGE_SIZE = 500
const TIMEOUT_MS = 20_000
const DAY_MS = 86_400_000
// Inter stamps an entry in Brasilia time, which has no daylight saving.
const BRASILIA_OFFSET = '-03:00'

type InterEntry = {
  idTransacao?: string
  dataInclusao?: string
  dataTransacao?: string
  tipoOperacao?: string
  valor?: string | number
  titulo?: string | null
  descricao?: string | null
}

type InterPage = {
  ultimaPagina?: boolean
  totalPaginas?: number
  transacoes?: InterEntry[]
}

// Inter can flag an empty window as not the last page, so the flag alone would
// page until the rate limit refuses the sync.
const hasMore = (answer: InterPage, page: number) =>
  answer.ultimaPagina === false &&
  (answer.transacoes ?? []).length > 0 &&
  page + 1 < (answer.totalPaginas ?? Infinity)

export type InterStatementProviderDeps = {
  credentials: Credentials
  clients?: BankClients
  now?: () => Date
  timeoutMs?: number
  sleep?: Sleep
}

// The Inter Empresas account read as a bank account: its balance and statement.
// Each entity's item id names the entity whose credentials open it.
export class InterStatementProvider implements OpenFinanceProvider {
  private readonly clients: BankClients

  constructor(private readonly deps: InterStatementProviderDeps) {
    this.clients = deps.clients ?? new BankClients()
  }

  async getItem(itemId: string): Promise<ProviderItem> {
    if (railProviderOf(itemId) !== 'inter') {
      throw new NotFoundError('Item')
    }
    return {
      itemId,
      institutionName: PROVIDER,
      status: 'UPDATED',
      lastUpdatedAt: null,
    }
  }

  async listAccounts(
    connection: OpenFinanceConnection,
  ): Promise<ProviderAccount[]> {
    const client = await this.client(connection)
    const balance = await this.get<{ disponivel?: number }>(
      client,
      '/saldo',
      'balance',
    )
    return [
      {
        externalId: connection.itemId,
        name: PROVIDER,
        type: 'CHECKING',
        balanceCents: toCents(balance.disponivel),
        currency: 'BRL',
      },
    ]
  }

  async listTransactions(
    connection: OpenFinanceConnection,
    accountExternalId: string,
    range: { from: string; to: string },
  ): Promise<ProviderTransaction[]> {
    const client = await this.client(connection)
    const entries: InterEntry[] = []
    for (const window of windowsOf(range)) {
      entries.push(...(await this.statement(client, window)))
    }
    return entries.flatMap(entry => toTransaction(entry, accountExternalId))
  }

  async listBills() {
    return []
  }

  async listConnectors() {
    return []
  }

  async listInvestments() {
    return []
  }

  async listInvestmentMovements() {
    return []
  }

  private client(connection: OpenFinanceConnection): Promise<InterClient> {
    return interClient(this.deps.credentials, this.clients, {
      entityId: entityOfRailItem(connection.itemId),
    })
  }

  private async statement(client: InterClient, window: Window) {
    const entries: InterEntry[] = []
    for (let page = 0; ; page += 1) {
      const query = new URLSearchParams({
        dataInicio: window.from,
        dataFim: window.to,
        pagina: String(page),
        tamanhoPagina: String(PAGE_SIZE),
      })
      const answer = await this.get<InterPage>(
        client,
        `/extrato/completo?${query.toString()}`,
        `statement ${window.from} to ${window.to}, page ${page}`,
      )
      entries.push(...(answer.transacoes ?? []))
      if (!hasMore(answer, page)) {
        return entries
      }
    }
  }

  private get<T>(client: InterClient, path: string, label: string) {
    return retryRead(() => this.getOnce<T>(client, path, label), {
      sleep: this.deps.sleep,
    })
  }

  // The label names what a failure lost, so the sync report can say it.
  private async getOnce<T>(
    client: InterClient,
    path: string,
    label: string,
  ): Promise<T> {
    const response = await withTimeout(
      client.bank.call({ method: 'GET', url: `${client.baseUrl}${path}` }),
      this.deps.timeoutMs ?? TIMEOUT_MS,
      label,
    )
    if (!isSuccess(response)) {
      throw new ProviderHttpError(
        PROVIDER,
        response.status,
        `${label}: ${bodySummary(response.text)}`,
      )
    }
    return readJson<T>(response)
  }
}

type Window = { from: string; to: string }

const dayOf = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / DAY_MS
const isoOf = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10)

function windowsOf(range: Window): Window[] {
  const last = dayOf(range.to)
  const windows: Window[] = []
  for (let start = dayOf(range.from); start <= last; ) {
    const end = Math.min(start + MAX_WINDOW_DAYS, last)
    windows.push({ from: isoOf(start), to: isoOf(end) })
    start = end + 1
  }
  return windows
}

function withTimeout<T>(call: Promise<T>, ms: number, label: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${PROVIDER} ${label} timed out after ${ms} ms`)),
      ms,
    )
  })
  return Promise.race([call, expired]).finally(() => clearTimeout(timer))
}

function bookedAtOf(inclusion: string | undefined): string | null {
  const instant = new Date(
    `${(inclusion ?? '').replace(' ', 'T')}${BRASILIA_OFFSET}`,
  )
  return Number.isNaN(instant.getTime()) ? null : instant.toISOString()
}

function toTransaction(
  entry: InterEntry,
  accountExternalId: string,
): ProviderTransaction[] {
  if (!entry.idTransacao || !entry.dataTransacao) {
    return []
  }
  const cents = toCents(entry.valor)
  return [
    {
      externalId: `${INTER_ID_PREFIX}${entry.idTransacao}`,
      accountExternalId,
      amountCents: entry.tipoOperacao === 'D' ? -cents : cents,
      currency: 'BRL',
      bookedOn: entry.dataTransacao,
      bookedAt: bookedAtOf(entry.dataInclusao),
      description: entry.titulo?.trim() || entry.descricao?.trim() || PROVIDER,
    },
  ]
}
