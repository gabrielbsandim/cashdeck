import {
  NotFoundError,
  type OpenFinanceProvider,
  ProviderNotConfiguredError,
} from '@cashdeck/application'
import { describe, expect, it } from 'vitest'
import { ProviderHttpError } from '@/http/transport'
import {
  AsaasStatementProvider,
  INTER_ID_PREFIX,
  InterStatementProvider,
  RailAccountRouter,
} from '@/index'
import { BankClients } from '@/rails/bank-client'
import { INTER_URLS } from '@/rails/inter-empresas-rail'
import { credentials } from '@/testing/provider-fixtures'
import { ScriptedTransport } from '@/testing/scripted-transport'

const HOST = INTER_URLS.production
const API = `${HOST}/banking/v2`
const TOKEN = `${HOST}/oauth/v2/token`
const ITEM = 'inter:company'
const link = { provider: 'inter', itemId: ITEM }
const SEEN = new Date('2026-10-15T23:30:00.000Z')
const env = {
  INTER_CLIENT_ID: 'client',
  INTER_CLIENT_SECRET: 'secret',
  INTER_CERT: 'cert',
  INTER_KEY: 'key',
}

function setup(scripted = new ScriptedTransport()) {
  scripted.on('POST', TOKEN, {
    json: { access_token: 'tok', expires_in: 3600 },
  })
  return new InterStatementProvider({
    credentials: credentials(env),
    clients: new BankClients(() => scripted.transport),
    now: () => SEEN,
    sleep: async () => undefined,
  })
}

const emptyPage = (overrides: Record<string, unknown> = {}) => ({
  totalPaginas: 1,
  totalElementos: 0,
  ultimaPagina: true,
  primeiraPagina: true,
  tamanhoPagina: 100,
  numeroDeElementos: 0,
  transacoes: [],
  ...overrides,
})

const debit = {
  idTransacao: 'id-debit',
  dataInclusao: '2026-11-19 11:29:04.000',
  dataTransacao: '2026-11-19',
  dataEfetivacao: '2026-11-19',
  tipoTransacao: 'OUTROS',
  tipoOperacao: 'D',
  valor: '1932.33',
  titulo: 'Pagamento Simples Nacional',
  descricao: 'Simples Nacional',
  numeroDocumento: '4479533',
  detalhes: null,
}

const credit = {
  idTransacao: 'id-credit',
  dataInclusao: '2026-11-20 09:00:00.000',
  dataTransacao: '2026-11-20',
  dataEfetivacao: '2026-11-20',
  tipoTransacao: 'PIX',
  tipoOperacao: 'C',
  valor: '2727.8',
  titulo: 'Pix recebido',
  descricao: 'Cliente Exemplo Ltda',
  detalhes: { endToEndId: 'E1' },
}

const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 86_400_000

describe('InterStatementProvider', () => {
  it('prefixes statement ids so they stay apart from other feeds', () => {
    expect(INTER_ID_PREFIX).toBe('inter:')
  })

  it('answers getItem only for its own items', async () => {
    const inter = setup()
    expect(await inter.getItem(ITEM)).toEqual({
      itemId: ITEM,
      institutionName: 'Inter',
      status: 'UPDATED',
      lastUpdatedAt: null,
    })
    await expect(inter.getItem('asaas:company')).rejects.toThrow(NotFoundError)
    await expect(
      inter.getItem('3f2c0a4e-0000-4000-8000-000000000000'),
    ).rejects.toThrow(NotFoundError)
    expect(await inter.listBills()).toEqual([])
    expect(await inter.listConnectors()).toEqual([])
    expect(await inter.listInvestments()).toEqual([])
    expect(await inter.listInvestmentMovements()).toEqual([])
  })

  it('reads the available balance as one checking account', async () => {
    const scripted = new ScriptedTransport().on('GET', `${API}/saldo`, {
      json: {
        bloqueadoCheque: 0,
        disponivel: 1234.56,
        bloqueadoJudicialmente: 0,
        bloqueadoAdministrativo: 0,
        limite: 0,
      },
    })
    expect(await setup(scripted).listAccounts(link)).toEqual([
      expect.objectContaining({
        externalId: ITEM,
        name: 'Inter',
        type: 'CHECKING',
        balanceCents: 123_456,
        currency: 'BRL',
      }),
    ])
  })

  it('resolves the credentials with the entity named by the item id', async () => {
    const scripted = new ScriptedTransport().on('GET', `${API}/saldo`, {
      json: { disponivel: 1 },
    })
    scripted.on('POST', TOKEN, { json: { access_token: 'tok' } })
    const scopes: unknown[] = []
    const inter = new InterStatementProvider({
      credentials: {
        get: async (name, scope) => {
          scopes.push(scope)
          return env[name as keyof typeof env] ?? null
        },
      },
      clients: new BankClients(() => scripted.transport),
    })
    await inter.listAccounts(link)
    expect(scopes.length).toBeGreaterThan(0)
    for (const scope of scopes) {
      expect(scope).toMatchObject({ entityId: 'company' })
    }
  })

  it('fails loudly without the Inter credentials', async () => {
    const inter = new InterStatementProvider({
      credentials: credentials({}),
      clients: new BankClients(() => new ScriptedTransport().transport),
    })
    await expect(inter.listAccounts(link)).rejects.toThrow(
      ProviderNotConfiguredError,
    )
  })

  it('signs the string amounts and keys entries by transaction id', async () => {
    const scripted = new ScriptedTransport().on(
      'GET',
      `${API}/extrato/completo`,
      { json: emptyPage({ transacoes: [credit, debit] }) },
    )
    const result = await setup(scripted).listTransactions(link, ITEM, {
      from: '2026-11-01',
      to: '2026-11-30',
    })
    expect(result).toEqual([
      expect.objectContaining({
        externalId: 'inter:id-credit',
        accountExternalId: ITEM,
        amountCents: 272_780,
        currency: 'BRL',
        bookedOn: '2026-11-20',
        bookedAt: '2026-11-20T12:00:00.000Z',
      }),
      expect.objectContaining({
        externalId: 'inter:id-debit',
        accountExternalId: ITEM,
        amountCents: -193_233,
        currency: 'BRL',
        bookedOn: '2026-11-19',
        bookedAt: '2026-11-19T14:29:04.000Z',
      }),
    ])
    expect(result[1]?.description).toMatch(/Simples Nacional/)
    expect(result[0]?.description).toMatch(/Pix recebido|Cliente Exemplo/)
  })

  it('leaves bookedAt empty when the inclusion time is missing or malformed', async () => {
    const missing = {
      ...debit,
      idTransacao: 'id-missing',
      dataInclusao: undefined,
    }
    const malformed = {
      ...credit,
      idTransacao: 'id-malformed',
      dataInclusao: 'ontem',
    }
    const scripted = new ScriptedTransport().on(
      'GET',
      `${API}/extrato/completo`,
      { json: emptyPage({ transacoes: [missing, malformed] }) },
    )
    const result = await setup(scripted).listTransactions(link, ITEM, {
      from: '2026-11-01',
      to: '2026-11-30',
    })
    expect(result.map(entry => entry.bookedAt)).toEqual([null, null])
  })

  it('trims descriptions and never leaves one empty', async () => {
    const blank = {
      ...debit,
      idTransacao: 'id-blank',
      titulo: '  ',
      descricao: null,
    }
    const padded = {
      ...credit,
      idTransacao: 'id-padded',
      titulo: '  Pix recebido  ',
      descricao: null,
    }
    const scripted = new ScriptedTransport().on(
      'GET',
      `${API}/extrato/completo`,
      { json: emptyPage({ transacoes: [blank, padded] }) },
    )
    const result = await setup(scripted).listTransactions(link, ITEM, {
      from: '2026-11-01',
      to: '2026-11-30',
    })
    expect(result).toHaveLength(2)
    for (const entry of result) {
      expect(entry.description.length).toBeGreaterThan(0)
      expect(entry.description).toBe(entry.description.trim())
    }
    expect(result[1]?.description).toBe('Pix recebido')
  })

  it.each([
    ['an empty page', emptyPage({ ultimaPagina: false, totalPaginas: 5 })],
    [
      'the page count',
      emptyPage({ ultimaPagina: false, totalPaginas: 1, transacoes: [credit] }),
    ],
  ])('stops paging at %s even when Inter says more follow', async (_, page) => {
    const scripted = new ScriptedTransport().on(
      'GET',
      `${API}/extrato/completo`,
      { json: page },
      { json: emptyPage({ transacoes: [debit] }) },
    )
    await setup(scripted).listTransactions(link, ITEM, {
      from: '2026-11-01',
      to: '2026-11-30',
    })
    const calls = scripted.requests.filter(request =>
      request.url.includes('/extrato/completo'),
    )
    expect(calls).toHaveLength(1)
  })

  it('follows pages until the last one', async () => {
    const scripted = new ScriptedTransport().on(
      'GET',
      `${API}/extrato/completo`,
      {
        json: emptyPage({
          ultimaPagina: false,
          primeiraPagina: true,
          totalPaginas: 2,
          transacoes: [credit],
        }),
      },
      {
        json: emptyPage({
          ultimaPagina: true,
          primeiraPagina: false,
          totalPaginas: 2,
          transacoes: [debit],
        }),
      },
    )
    const result = await setup(scripted).listTransactions(link, ITEM, {
      from: '2026-11-01',
      to: '2026-11-30',
    })
    expect(result.map(entry => entry.externalId)).toEqual([
      'inter:id-credit',
      'inter:id-debit',
    ])
    const pages = scripted.requests
      .filter(request => request.url.includes('/extrato/completo'))
      .map(request => new URL(request.url).searchParams.get('pagina'))
    expect(pages).toEqual(['0', '1'])
  })

  it('splits a 200 day range into windows of at most 89 days, each day once', async () => {
    const scripted = new ScriptedTransport().on(
      'GET',
      `${API}/extrato/completo`,
      { json: emptyPage() },
    )
    await setup(scripted).listTransactions(link, ITEM, {
      from: '2026-01-01',
      to: '2026-07-19',
    })
    const windows = scripted.requests
      .filter(request => request.url.includes('/extrato/completo'))
      .map(request => new URL(request.url).searchParams)
      .filter(params => params.get('pagina') === '0')
      .map(params => ({
        start: params.get('dataInicio') as string,
        end: params.get('dataFim') as string,
      }))
    expect(windows.length).toBeGreaterThanOrEqual(3)
    expect(windows[0]?.start).toBe('2026-01-01')
    expect(windows[windows.length - 1]?.end).toBe('2026-07-19')
    let covered = 0
    windows.forEach((window, index) => {
      const span = day(window.end) - day(window.start)
      expect(span).toBeGreaterThanOrEqual(0)
      expect(span).toBeLessThanOrEqual(89)
      covered += span + 1
      const previous = windows[index - 1]
      if (previous) {
        expect(day(window.start)).toBe(day(previous.end) + 1)
      }
    })
    expect(covered).toBe(200)
  })

  it('asks for a short range in a single window', async () => {
    const scripted = new ScriptedTransport().on(
      'GET',
      `${API}/extrato/completo`,
      { json: emptyPage() },
    )
    await setup(scripted).listTransactions(link, ITEM, {
      from: '2026-11-05',
      to: '2026-11-05',
    })
    const params = scripted.requests
      .filter(request => request.url.includes('/extrato/completo'))
      .map(request => new URL(request.url).searchParams)
    expect(params).toHaveLength(1)
    expect(params[0]?.get('dataInicio')).toBe('2026-11-05')
    expect(params[0]?.get('dataFim')).toBe('2026-11-05')
  })

  it('throws ProviderHttpError on a refused balance or statement call', async () => {
    const balance = new ScriptedTransport().on('GET', `${API}/saldo`, {
      status: 403,
      text: 'forbidden',
    })
    await expect(setup(balance).listAccounts(link)).rejects.toThrow(
      ProviderHttpError,
    )
    const refused = new ScriptedTransport().on(
      'GET',
      `${API}/extrato/completo`,
      {
        status: 400,
        json: {
          title: 'Dados inválidos.',
          violacoes: [{ razao: 'Período máximo entre as datas é de 90 dias.' }],
        },
      },
    )
    await expect(
      setup(refused).listTransactions(link, ITEM, {
        from: '2026-11-01',
        to: '2026-11-30',
      }),
    ).rejects.toThrow(ProviderHttpError)
  })

  it('reads the balance again after a momentary 503', async () => {
    const scripted = new ScriptedTransport().on(
      'GET',
      `${API}/saldo`,
      { status: 503, text: 'Service Unavailable' },
      { json: { disponivel: 10.5 } },
    )
    const [account] = await setup(scripted).listAccounts(link)
    expect(account?.balanceCents).toBe(1_050)
  })

  it('reads a refused page again without repeating the ones it has', async () => {
    const scripted = new ScriptedTransport().on(
      'GET',
      `${API}/extrato/completo`,
      {
        json: emptyPage({
          ultimaPagina: false,
          totalPaginas: 2,
          transacoes: [credit],
        }),
      },
      { status: 429, text: '' },
      { json: emptyPage({ totalPaginas: 2, transacoes: [debit] }) },
    )
    const result = await setup(scripted).listTransactions(link, ITEM, {
      from: '2026-11-01',
      to: '2026-11-30',
    })
    expect(result.map(entry => entry.externalId)).toEqual([
      'inter:id-credit',
      'inter:id-debit',
    ])
  })

  it('names the read it lost when Inter stays down', async () => {
    const scripted = new ScriptedTransport().on('GET', `${API}/saldo`, {
      status: 503,
      text: 'Service Unavailable',
    })
    await expect(setup(scripted).listAccounts(link)).rejects.toThrow(
      'Inter answered 503: balance',
    )
    const reads = scripted.requests.filter(r => r.url === `${API}/saldo`)
    expect(reads).toHaveLength(3)
  })

  it('does not turn a failed later window or page into a shorter list', async () => {
    const scripted = new ScriptedTransport().on(
      'GET',
      `${API}/extrato/completo`,
      { json: emptyPage({ transacoes: [credit] }) },
      { status: 500, text: 'down' },
    )
    await expect(
      setup(scripted).listTransactions(link, ITEM, {
        from: '2026-01-01',
        to: '2026-07-19',
      }),
    ).rejects.toThrow(ProviderHttpError)
    const paged = new ScriptedTransport().on(
      'GET',
      `${API}/extrato/completo`,
      {
        json: emptyPage({
          ultimaPagina: false,
          totalPaginas: 2,
          transacoes: [credit],
        }),
      },
      { status: 500, text: 'down' },
    )
    await expect(
      setup(paged).listTransactions(link, ITEM, {
        from: '2026-11-01',
        to: '2026-11-30',
      }),
    ).rejects.toThrow(ProviderHttpError)
  })
})

describe('InterStatementProvider timeout', () => {
  it('gives up on a call that never answers and names what it lost', async () => {
    const hanging = new InterStatementProvider({
      credentials: credentials(env),
      clients: new BankClients(
        () => async request =>
          request.url === TOKEN
            ? {
                status: 200,
                headers: {},
                text: JSON.stringify({ access_token: 'tok', expires_in: 3600 }),
              }
            : new Promise(() => undefined),
      ),
      timeoutMs: 5,
    })
    await expect(
      hanging.listTransactions(link, ITEM, {
        from: '2026-11-01',
        to: '2026-11-30',
      }),
    ).rejects.toThrow('statement 2026-11-01 to 2026-11-30, page 0 timed out')
  })
})

describe('AsaasStatementProvider with Inter items', () => {
  it('rejects an inter item', async () => {
    const asaas = new AsaasStatementProvider({
      credentials: credentials({ ASAAS_API_KEY: 'key-test' }),
      transport: new ScriptedTransport().transport,
    })
    await expect(asaas.getItem(ITEM)).rejects.toThrow(NotFoundError)
    expect((await asaas.getItem('asaas:company')).itemId).toBe('asaas:company')
  })
})

describe('RailAccountRouter', () => {
  const recorder = (name: string, calls: string[]): OpenFinanceProvider => ({
    getItem: async itemId => {
      calls.push(`${name}:getItem:${itemId}`)
      return {
        itemId,
        institutionName: name,
        status: 'UPDATED',
        lastUpdatedAt: null,
      }
    },
    listAccounts: async () => {
      calls.push(`${name}:listAccounts`)
      return []
    },
    listTransactions: async () => {
      calls.push(`${name}:listTransactions`)
      return []
    },
    listBills: async () => {
      calls.push(`${name}:listBills`)
      return []
    },
    listConnectors: async () => {
      calls.push(`${name}:listConnectors`)
      return []
    },
    listInvestments: async () => {
      calls.push(`${name}:listInvestments`)
      return []
    },
    listInvestmentMovements: async () => {
      calls.push(`${name}:listInvestmentMovements`)
      return []
    },
  })

  it('sends each rail item to its provider and the rest to the banks', async () => {
    const calls: string[] = []
    const router = new RailAccountRouter(recorder('banks', calls), {
      asaas: recorder('asaas', calls),
      inter: recorder('inter', calls),
    })
    const range = { from: '2026-10-01', to: '2026-10-15' }
    const connections = [
      { provider: 'pluggy', itemId: 'item-1' },
      { provider: 'asaas', itemId: 'asaas:pf' },
      { provider: 'inter', itemId: 'inter:pj' },
    ]
    for (const connection of connections) {
      await router.getItem(connection.itemId)
      await router.listAccounts(connection)
      await router.listTransactions(connection, 'acc', range)
      await router.listBills(connection, 'acc')
      await router.listInvestments(connection)
      await router.listInvestmentMovements(connection, 'inv')
    }
    await router.listConnectors()
    const own = (name: string, id: string) => [
      `${name}:getItem:${id}`,
      `${name}:listAccounts`,
      `${name}:listTransactions`,
      `${name}:listBills`,
      `${name}:listInvestments`,
      `${name}:listInvestmentMovements`,
    ]
    expect(calls).toEqual([
      ...own('banks', 'item-1'),
      ...own('asaas', 'asaas:pf'),
      ...own('inter', 'inter:pj'),
      'banks:listConnectors',
    ])
  })
})
