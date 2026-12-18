import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { URL } from 'node:url'
import {
  askForPix,
  configPath,
  loadConfig,
  parseAmount,
  parseServer,
  readRequest,
  saveConfig,
  signIn,
} from './pix-request-lib.mjs'

const CONFIG = { server: 'https://api.example.com', token: 'request-token' }
const BODY = { clientId: 'req-00000001', handle: 'ana', amountCents: 100 }

const answer = (status, body) => Response.json(body, { status })

// Plays the given answers in order; a function may throw like a lost network.
function scripted(...answers) {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url, ...init, body: init.body && JSON.parse(init.body) })
    return answers[calls.length - 1]()
  }
  return { calls, fetcher }
}

const lost = () => {
  throw new TypeError('fetch failed')
}
const card = () => answer(201, { data: { id: 's.req-00000001' } })

describe('parseAmount', () => {
  it('turns reais with two decimals into integer cents', () => {
    assert.equal(parseAmount('4705.00'), 470500)
    assert.equal(parseAmount('0.01'), 1)
    assert.equal(parseAmount('0.99'), 99)
    assert.equal(parseAmount('1000000.00'), 100000000)
    assert.equal(parseAmount('007.50'), 750)
  })

  it('does not drift on amounts a float multiplication gets wrong', () => {
    assert.equal(parseAmount('1.15'), 115)
    assert.equal(parseAmount('4.35'), 435)
    assert.equal(parseAmount('0.29'), 29)
    assert.equal(parseAmount('19.99'), 1999)
    assert.ok(Number.isInteger(parseAmount('8.20')))
  })

  const refused = [
    ['no decimals', '4705'],
    ['one decimal', '4705.0'],
    ['three decimals', '4705.000'],
    ['a comma', '4705,00'],
    ['a thousands separator', '4,705.00'],
    ['a sign', '-10.00'],
    ['a plus sign', '+10.00'],
    ['no integer part', '.50'],
    ['zero', '0.00'],
    ['zero with padding', '000.00'],
    ['an empty string', ''],
    ['a leading space', ' 4705.00'],
    ['a trailing newline', '4705.00\n'],
    ['letters', 'abc'],
    ['an exponent', '1e3.00'],
    ['a currency symbol', 'R$ 10.00'],
    ['full width digits', '１０.００'],
  ]

  for (const [name, input] of refused) {
    it(`refuses ${name}`, () => {
      assert.throws(() => parseAmount(input))
    })
  }

  it('refuses what is not a string', () => {
    assert.throws(() => parseAmount(undefined))
    assert.throws(() => parseAmount(null))
    assert.throws(() => parseAmount(4705))
  })
})

describe('parseServer', () => {
  it('keeps the origin of an https address, and of http on this computer', () => {
    assert.equal(parseServer('https://api.example.com/x?y=1'), CONFIG.server)
    assert.equal(parseServer('http://localhost:3100/'), 'http://localhost:3100')
  })

  it('refuses any other address', () => {
    for (const url of [
      'http://api.example.com',
      'http://localhost.example.com',
      'ftp://localhost',
      'api.example.com',
    ]) {
      assert.throws(() => parseServer(url))
    }
  })
})

describe('the saved access', () => {
  it('lives under XDG_CONFIG_HOME, readable by its owner alone', () => {
    const home = mkdtempSync(join(tmpdir(), 'pix-request-'))
    const path = configPath({ XDG_CONFIG_HOME: home })
    assert.equal(path, join(home, 'cashdeck', 'pix-request.json'))
    saveConfig(path, { ...CONFIG, token: 'old' })
    saveConfig(path, CONFIG)
    assert.deepEqual(loadConfig(path), CONFIG)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    assert.equal(statSync(dirname(path)).mode & 0o777, 0o700)
    assert.deepEqual(readdirSync(dirname(path)), ['pix-request.json'])
  })

  it('asks for a login when there is none', () => {
    assert.throws(() => loadConfig('/nonexistent/file.json'), /login/)
  })
})

describe('signIn', () => {
  it('trades the static token for a REQUEST session and drops it', async () => {
    const { calls, fetcher } = scripted(() =>
      answer(201, { data: { token: 'new', session: { scope: 'REQUEST' } } }),
    )
    const saved = await signIn(CONFIG.server, 'static', 'Laptop', fetcher)
    assert.deepEqual(saved, { server: CONFIG.server, token: 'new' })
    assert.equal(calls[0].url, `${CONFIG.server}/api/v1/sessions`)
    assert.equal(calls[0].headers.authorization, 'Bearer static')
    assert.equal(calls[0].body.scope, 'REQUEST')
  })

  it('refuses a full session, as an older server would give', async () => {
    const { fetcher } = scripted(() =>
      answer(201, { data: { token: 'new', session: {} } }),
    )
    await assert.rejects(signIn(CONFIG.server, 'static', 'Laptop', fetcher))
  })
})

describe('askForPix', () => {
  it('repeats the same clientId when the answer is lost or the server fails', async () => {
    const { calls, fetcher } = scripted(lost, () => answer(502, {}), card)
    const data = await askForPix(CONFIG, BODY, { fetcher, delays: [0, 0] })
    assert.equal(data.id, 's.req-00000001')
    assert.deepEqual(
      calls.map(call => call.body),
      [BODY, BODY, BODY],
    )
  })

  it('does not repeat a refusal, and shows its reason', async () => {
    const { calls, fetcher } = scripted(() =>
      answer(404, { error: { message: 'Contact was not found.' } }),
    )
    await assert.rejects(
      askForPix(CONFIG, BODY, { fetcher, delays: [0, 0] }),
      /Contact was not found/,
    )
    assert.equal(calls.length, 1)
  })

  it('gives up after the last try', async () => {
    const { calls, fetcher } = scripted(lost, lost, lost)
    await assert.rejects(askForPix(CONFIG, BODY, { fetcher, delays: [0, 0] }))
    assert.equal(calls.length, 3)
  })
})

describe('readRequest', () => {
  it('reads one request by its id', async () => {
    const { calls, fetcher } = scripted(() =>
      answer(200, { data: { status: 'PENDING' } }),
    )
    const data = await readRequest(CONFIG, 's.req/1', fetcher)
    assert.equal(data.status, 'PENDING')
    assert.equal(calls[0].url, `${CONFIG.server}/api/v1/pix-requests/s.req%2F1`)
  })
})

describe('the script files', () => {
  const files = ['pix-request.mjs', 'pix-request-lib.mjs']

  it('import nothing but node built-ins and each other', () => {
    for (const file of files) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
      const specifiers = [
        ...source.matchAll(
          /(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g,
        ),
      ].map(match => match[1])
      for (const specifier of specifiers) {
        assert.match(specifier, /^(node:|\.\/)/, `${file} imports ${specifier}`)
      }
    }
  })
})
