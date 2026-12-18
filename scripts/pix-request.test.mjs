import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { configPath, saveConfig } from './pix-request-lib.mjs'

const SCRIPT = fileURLToPath(new URL('./pix-request.mjs', import.meta.url))
const ASK = ['ask', '--to', 'ana', '--amount', '4705.00', '--from', 'PJ']

let server
let bodies = []
let home

function runScript(args) {
  const env = { ...process.env, XDG_CONFIG_HOME: home }
  return new Promise(resolve => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => (stdout += chunk))
    child.stderr.on('data', chunk => (stderr += chunk))
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

before(async () => {
  server = createServer((request, response) => {
    let raw = ''
    request.on('data', chunk => (raw += chunk))
    request.on('end', () => {
      if (request.method === 'POST') {
        bodies.push(JSON.parse(raw))
      }
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ data: { id: 's.req-1', purpose: null } }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  home = mkdtempSync(join(tmpdir(), 'pix-request-'))
  saveConfig(configPath({ XDG_CONFIG_HOME: home }), {
    server: `http://127.0.0.1:${server.address().port}`,
    token: 'request-token',
  })
})

after(() => new Promise(resolve => server.close(resolve)))

describe('ask --purpose', () => {
  it('sends pro-labore as PRO_LABORE', async () => {
    bodies = []
    const run = await runScript([...ASK, '--purpose', 'pro-labore'])
    assert.equal(run.code, 0, run.stderr)
    assert.equal(bodies.length, 1)
    assert.equal(bodies[0].purpose, 'PRO_LABORE')
    assert.equal(bodies[0].entity, 'PJ')
    bodies = []
    const plain = await runScript(ASK)
    assert.equal(plain.code, 0, plain.stderr)
    assert.equal(bodies[0].purpose, undefined)
  })

  it('sends lucro as PROFIT_DISTRIBUTION', async () => {
    bodies = []
    const run = await runScript([...ASK, '--purpose', 'lucro'])
    assert.equal(run.code, 0, run.stderr)
    assert.equal(bodies[0].purpose, 'PROFIT_DISTRIBUTION')
  })

  it('refuses any other value before any call, with a message about the purpose', async () => {
    bodies = []
    const run = await runScript([...ASK, '--purpose', 'bonus'])
    assert.notEqual(run.code, 0)
    assert.equal(bodies.length, 0)
    assert.doesNotMatch(run.stderr, /unknown option/i)
    assert.match(run.stderr, /pro-labore/)
    assert.match(run.stderr, /lucro/)
    const api = await runScript([...ASK, '--purpose', 'PRO_LABORE'])
    assert.notEqual(api.code, 0)
    assert.equal(bodies.length, 0)
    assert.doesNotMatch(api.stderr, /unknown option/i)
  })
})
