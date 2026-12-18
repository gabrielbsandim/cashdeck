#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { text } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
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

const USAGE = `Ask for a Pix that you approve in the Cashdeck app.

  login  --server https://api.example.com [--device "My laptop"]
  ask    --to <contact handle> --amount 4705.00 --from PJ|PF [--note "..."]
         [--purpose pro-labore|lucro]
  status <id>`

const PURPOSES = { 'pro-labore': 'PRO_LABORE', lucro: 'PROFIT_DISTRIBUTION' }

const ENTER = ['\r', '\n']
const ERASE = ['\u007f', '\b']
const INTERRUPT = '\u0003'

// Raw mode keeps the token off the screen and out of the shell history.
function typeHidden(prompt) {
  const { stdin, stderr } = process
  stderr.write(prompt)
  stdin.setRawMode(true)
  stdin.setEncoding('utf8')
  return new Promise((resolve, reject) => {
    let typed = ''
    const finish = settle => {
      stdin.setRawMode(false)
      stdin.pause()
      stdin.off('data', read)
      stderr.write('\n')
      settle()
    }
    const take = key => {
      if (ERASE.includes(key)) {
        typed = typed.slice(0, -1)
        return
      }
      typed += key
    }
    function read(chunk) {
      for (const key of chunk) {
        if (key === INTERRUPT) {
          return finish(() => reject(new Error('Cancelled.')))
        }
        if (ENTER.includes(key)) {
          return finish(() => resolve(typed))
        }
        take(key)
      }
    }
    stdin.on('data', read)
  })
}

async function readToken() {
  const raw = process.stdin.isTTY
    ? await typeHidden('Cashdeck API token (hidden): ')
    : await text(process.stdin)
  const token = raw.trim()
  if (!token) {
    throw new Error('No token given.')
  }
  return token
}

async function login({ server, device }) {
  if (!server) {
    throw new Error('Give the --server address.')
  }
  const origin = parseServer(server)
  const name = device ?? `Terminal ${hostname()}`
  saveConfig(configPath(), await signIn(origin, await readToken(), name))
  console.log('Access saved. It can only ask for a Pix, never approve one.')
}

function purposeFrom(text) {
  if (text === undefined) {
    return undefined
  }
  if (!Object.hasOwn(PURPOSES, text)) {
    throw new Error('Give --purpose pro-labore or --purpose lucro.')
  }
  return PURPOSES[text]
}

async function ask({ to, amount, from, note, purpose }) {
  if (!to || !['PF', 'PJ'].includes(from)) {
    throw new Error('Give --to and --from PJ or PF.')
  }
  const body = {
    clientId: randomUUID(),
    handle: to,
    amountCents: parseAmount(amount),
    entity: from,
    purpose: purposeFrom(purpose),
    note,
  }
  console.log(JSON.stringify(await askForPix(loadConfig(configPath()), body)))
}

async function status(id) {
  if (!id) {
    throw new Error('Give the id of the request.')
  }
  console.log(JSON.stringify(await readRequest(loadConfig(configPath()), id)))
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      device: { type: 'string' },
      to: { type: 'string' },
      amount: { type: 'string' },
      from: { type: 'string' },
      note: { type: 'string' },
      purpose: { type: 'string' },
    },
  })
  const [command, id] = positionals
  switch (command) {
    case 'login':
      return login(values)
    case 'ask':
      return ask(values)
    case 'status':
      return status(id)
    default:
      console.log(USAGE)
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
