import { describe, expect, it } from 'vitest'
import { serializeCanonical } from '@/invoices/sefin/canonical-xml'

const NFSE = 'http://www.sped.fazenda.gov.br/nfse'
const DSIG = 'http://www.w3.org/2000/09/xmldsig#'

describe('serializeCanonical', () => {
  it('never self-closes, because <x/> and <x></x> digest differently', () => {
    expect(serializeCanonical({ name: 'empty' })).toBe('<empty></empty>')
  })

  it('sorts attributes, so builders can list fields in schema order', () => {
    expect(
      serializeCanonical({ name: 'DPS', attrs: { versao: '1.01', Id: 'x' } }),
    ).toBe('<DPS Id="x" versao="1.01"></DPS>')
  })

  it('sorts three attributes that arrive in neither order', () => {
    expect(
      serializeCanonical({ name: 'e', attrs: { b: '2', c: '3', a: '1' } }),
    ).toBe('<e a="1" b="2" c="3"></e>')
  })

  it('drops an attribute with no value instead of writing it empty', () => {
    expect(
      serializeCanonical({
        name: 'e',
        attrs: { a: null, b: undefined, c: '1' },
      }),
    ).toBe('<e c="1"></e>')
  })

  it('drops null and undefined children', () => {
    expect(
      serializeCanonical({
        name: 'group',
        children: [{ name: 'a', text: '1' }, null, undefined],
      }),
    ).toBe('<group><a>1</a></group>')
  })

  it('declares the default namespace on the apex when asked', () => {
    expect(
      serializeCanonical(
        { name: 'infDPS', children: [{ name: 'serie', text: '1' }] },
        { defaultNamespace: NFSE },
      ),
    ).toBe(`<infDPS xmlns="${NFSE}"><serie>1</serie></infDPS>`)
  })

  it('re-declares a namespace only where it actually changes', () => {
    const xml = serializeCanonical(
      {
        name: 'DPS',
        children: [
          { name: 'infDPS', children: [{ name: 'serie', text: '1' }] },
          {
            name: 'Signature',
            xmlns: DSIG,
            children: [{ name: 'SignatureValue', text: 'aa' }],
          },
        ],
      },
      { defaultNamespace: NFSE },
    )
    expect(xml).toContain('<infDPS><serie>1</serie></infDPS>')
    expect(xml).toContain(`<Signature xmlns="${DSIG}">`)
    expect(xml).toContain('<SignatureValue>aa</SignatureValue>')
  })

  it('writes no namespace at all when none was given', () => {
    expect(serializeCanonical({ name: 'e', text: '1' })).toBe('<e>1</e>')
  })

  it('escapes &, < and > in text', () => {
    expect(serializeCanonical({ name: 'd', text: 'a & b < c > d' })).toBe(
      '<d>a &amp; b &lt; c &gt; d</d>',
    )
  })

  it('leaves tab and newline alone in text and escapes them in an attribute', () => {
    expect(serializeCanonical({ name: 'd', text: 'a\tb\nc' })).toBe(
      '<d>a\tb\nc</d>',
    )
    expect(serializeCanonical({ name: 'd', attrs: { a: 'x\ty\nz' } })).toBe(
      '<d a="x&#x9;y&#xA;z"></d>',
    )
  })

  it('escapes a quote in an attribute and a carriage return everywhere', () => {
    expect(serializeCanonical({ name: 'd', attrs: { a: 'say "hi"' } })).toBe(
      '<d a="say &quot;hi&quot;"></d>',
    )
    expect(serializeCanonical({ name: 'd', text: 'a\rb' })).toBe(
      '<d>a&#xD;b</d>',
    )
  })

  it('normalises CRLF to LF before escaping, as C14N reads it', () => {
    expect(serializeCanonical({ name: 'd', text: 'a\r\nb' })).toBe(
      '<d>a\nb</d>',
    )
  })

  it('treats empty and null text as no text', () => {
    expect(serializeCanonical({ name: 'd', text: '' })).toBe('<d></d>')
    expect(serializeCanonical({ name: 'd', text: null })).toBe('<d></d>')
  })
})

describe('serializeCanonical refusals', () => {
  it('refuses mixed content', () => {
    expect(() =>
      serializeCanonical({
        name: 'd',
        text: 'text',
        children: [{ name: 'x' }],
      }),
    ).toThrow(/mixed content/i)
  })

  it('refuses an element name that is not a name', () => {
    expect(() => serializeCanonical({ name: '1note' })).toThrow(
      /invalid xml element name/i,
    )
    expect(() => serializeCanonical({ name: 'a b' })).toThrow(
      /invalid xml element name/i,
    )
  })

  it('refuses an attribute name that is not a name', () => {
    expect(() =>
      serializeCanonical({ name: 'd', attrs: { '1a': 'x' } }),
    ).toThrow(/invalid xml attribute name/i)
  })

  it('refuses a namespace smuggled in as an attribute', () => {
    expect(() =>
      serializeCanonical({ name: 'd', attrs: { xmlns: 'urn:x' } }),
    ).toThrow(/namespace/i)
    expect(() =>
      serializeCanonical({ name: 'd', attrs: { 'xmlns:ds': 'urn:x' } }),
    ).toThrow(/namespace/i)
  })

  it('checks a nested element too, not only the apex', () => {
    expect(() =>
      serializeCanonical({ name: 'd', children: [{ name: 'x y' }] }),
    ).toThrow(/invalid xml element name/i)
  })
})
