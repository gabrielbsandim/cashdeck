import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { URL } from 'node:url'
import { parseAmount } from './pix-request-lib.mjs'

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
