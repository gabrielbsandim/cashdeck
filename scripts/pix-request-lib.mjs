import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']
const RETRY_DELAYS_MS = [1_000, 3_000]
const TIMEOUT_MS = 30_000

// Only 4705.00 reads: a comma or a thousands separator could mean another sum.
export function parseAmount(text) {
  if (typeof text !== 'string' || !/^\d+\.\d{2}$/.test(text)) {
    throw new Error('Write the amount as 4705.00, with two decimals.')
  }
  const cents = Number(text.replace('.', ''))
  if (cents === 0 || !Number.isSafeInteger(cents)) {
    throw new Error('The amount is out of range.')
  }
  return cents
}

export function parseServer(text) {
  const url = new URL(text)
  const local = LOCAL_HOSTS.includes(url.hostname)
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('The server address must use https.')
  }
  return url.origin
}

export function configPath(env = process.env) {
  const base = env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(base, 'cashdeck', 'pix-request.json')
}

// Written aside and renamed, so the token is never in a file others can read.
export function saveConfig(path, config) {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const draft = `${path}.${process.pid}`
  writeFileSync(draft, JSON.stringify(config), { mode: 0o600, flag: 'wx' })
  renameSync(draft, path)
}

export function loadConfig(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error('No access saved on this computer. Run login first.')
  }
}

async function send(fetcher, config, path, body) {
  const response = await fetcher(`${config.server}/api/v1${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${config.token}`,
      'content-type': 'application/json',
    },
    body: body && JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const answer = await response.json().catch(() => null)
  return { status: response.status, answer }
}

function dataOf({ status, answer }) {
  if (status < 200 || status > 299) {
    throw new Error(answer?.error?.message ?? `The server answered ${status}.`)
  }
  return answer.data
}

export async function signIn(server, staticToken, deviceName, fetcher = fetch) {
  const created = dataOf(
    await send(fetcher, { server, token: staticToken }, '/sessions', {
      deviceName,
      platform: 'WEB',
      scope: 'REQUEST',
    }),
  )
  if (created.session?.scope !== 'REQUEST') {
    throw new Error('The server gave a full session. Nothing was saved.')
  }
  return { server, token: created.token }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// A lost answer may hide a request that arrived, so every try repeats the same
// clientId and the server keeps one card.
export async function askForPix(
  config,
  body,
  { fetcher = fetch, delays = RETRY_DELAYS_MS } = {},
) {
  for (const delay of delays) {
    const result = await send(fetcher, config, '/pix-requests', body).catch(
      () => null,
    )
    if (result && result.status < 500) {
      return dataOf(result)
    }
    await wait(delay)
  }
  return dataOf(await send(fetcher, config, '/pix-requests', body))
}

export async function readRequest(config, id, fetcher = fetch) {
  return dataOf(
    await send(fetcher, config, `/pix-requests/${encodeURIComponent(id)}`),
  )
}
