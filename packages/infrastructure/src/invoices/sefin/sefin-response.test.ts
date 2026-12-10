import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  hasCancellationEvent,
  readDpsAnswer,
  readNfse,
  readRejections,
} from '@/invoices/sefin/sefin-response'

const ACCESS_KEY = '35220311222333000181550010000001231000000017'
const BODY_MARKER = 'hostile-body-marker-8842'

const NFSE_XML = `<?xml version="1.0" encoding="UTF-8"?><NFSe xmlns="http://www.sped.fazenda.gov.br/nfse"><infNFSe Id="NFS${ACCESS_KEY}"><nNFSe>123</nNFSe><emit><CNPJ>11222333000181</CNPJ><xNome>EXAMPLE SERVICES LTDA</xNome></emit></infNFSe></NFSe>`

function pack(xml: string): string {
  return gzipSync(Buffer.from(xml, 'utf8')).toString('base64')
}

function throwsOf(action: () => unknown): unknown {
  try {
    action()
  } catch (error) {
    return error
  }
  return null
}

function messageOf(action: () => unknown): string {
  const error = throwsOf(action)
  return error instanceof Error ? error.message : ''
}

describe('readNfse (criterion 5)', () => {
  it('decodes the gzip base64 NFS-e and returns key, number and xml', () => {
    const body = JSON.stringify({
      chaveAcesso: ACCESS_KEY,
      nfseXmlGZipB64: pack(NFSE_XML),
    })
    expect(readNfse(body)).toEqual({
      accessKey: ACCESS_KEY,
      number: '123',
      xml: NFSE_XML,
    })
  })

  it('throws when the json has no nfseXmlGZipB64, without echoing the body', () => {
    const body = JSON.stringify({ chaveAcesso: ACCESS_KEY, extra: BODY_MARKER })
    expect(throwsOf(() => readNfse(body))).toBeInstanceOf(Error)
    expect(messageOf(() => readNfse(body))).not.toContain(BODY_MARKER)
  })

  it('throws when the body is not json, without echoing the body', () => {
    const body = `<html>${BODY_MARKER}</html>`
    expect(throwsOf(() => readNfse(body))).toBeInstanceOf(Error)
    expect(messageOf(() => readNfse(body))).not.toContain(BODY_MARKER)
  })

  it('throws on an empty body', () => {
    expect(throwsOf(() => readNfse(''))).toBeInstanceOf(Error)
  })

  it('throws on a payload that is not gzip, without echoing it', () => {
    const body = JSON.stringify({
      chaveAcesso: ACCESS_KEY,
      nfseXmlGZipB64: Buffer.from(BODY_MARKER).toString('base64'),
    })
    expect(throwsOf(() => readNfse(body))).toBeInstanceOf(Error)
    expect(messageOf(() => readNfse(body))).not.toContain(BODY_MARKER)
  })

  it('throws on a truncated gzip stream', () => {
    const whole = gzipSync(Buffer.from(NFSE_XML, 'utf8'))
    const body = JSON.stringify({
      chaveAcesso: ACCESS_KEY,
      nfseXmlGZipB64: whole.subarray(0, whole.length - 12).toString('base64'),
    })
    expect(throwsOf(() => readNfse(body))).toBeInstanceOf(Error)
  })

  it('throws when the access key is missing', () => {
    const body = JSON.stringify({ nfseXmlGZipB64: pack(NFSE_XML) })
    expect(throwsOf(() => readNfse(body))).toBeInstanceOf(Error)
  })

  it('throws when the decoded document has no nNFSe', () => {
    const xml = NFSE_XML.replace('<nNFSe>123</nNFSe>', '')
    const body = JSON.stringify({
      chaveAcesso: ACCESS_KEY,
      nfseXmlGZipB64: pack(xml),
    })
    expect(throwsOf(() => readNfse(body))).toBeInstanceOf(Error)
  })

  it('does not echo the decoded document when it throws', () => {
    const xml = `<NFSe><infNFSe>${BODY_MARKER}</infNFSe></NFSe>`
    const body = JSON.stringify({
      chaveAcesso: ACCESS_KEY,
      nfseXmlGZipB64: pack(xml),
    })
    expect(throwsOf(() => readNfse(body))).toBeInstanceOf(Error)
    expect(messageOf(() => readNfse(body))).not.toContain(BODY_MARKER)
  })

  it.each(['[]', '"text"', 'null'])(
    'throws instead of returning when the json is %s',
    body => {
      expect(throwsOf(() => readNfse(body))).toBeInstanceOf(Error)
    },
  )
})

describe('readRejections (criterion 6)', () => {
  it('returns every erros entry in order with its code and message', () => {
    const body = JSON.stringify({
      erros: [
        { Codigo: 'E0039', Descricao: 'First failure', Complemento: 'campo A' },
        { Codigo: 'E0100', Descricao: 'Second failure' },
        { Codigo: 'E0200', Descricao: 'Third failure' },
      ],
    })
    const result = readRejections(body)
    expect(result.map(entry => entry.code)).toEqual(['E0039', 'E0100', 'E0200'])
    expect(result[0]?.message).toContain('First failure')
    expect(result[0]?.message).toContain('campo A')
    expect(result[1]?.message).toContain('Second failure')
  })

  it('reads the singular erro envelope as one entry', () => {
    const body = JSON.stringify({
      erro: { Codigo: 'E0404', Descricao: 'Not found' },
    })
    const result = readRejections(body)
    expect(result).toHaveLength(1)
    expect(result[0]?.code).toBe('E0404')
    expect(result[0]?.message).toContain('Not found')
  })

  it('reads lower case keys as well', () => {
    const body = JSON.stringify({
      erros: [{ codigo: 'E0001', descricao: 'lower', complemento: 'extra' }],
    })
    const result = readRejections(body)
    expect(result[0]?.code).toBe('E0001')
    expect(result[0]?.message).toContain('lower')
    expect(result[0]?.message).toContain('extra')
  })

  it('returns one generic entry for a non-json body, without the body', () => {
    const result = readRejections(`<html>${BODY_MARKER}</html>`)
    expect(result).toHaveLength(1)
    expect(result[0]?.code).toBeTruthy()
    expect(JSON.stringify(result)).not.toContain(BODY_MARKER)
  })

  it('returns one generic entry for an empty body', () => {
    const result = readRejections('')
    expect(result).toHaveLength(1)
    expect(result[0]?.code).toBeTruthy()
  })
})

describe('hasCancellationEvent (criterion 7)', () => {
  const cancellation = `<evento><infEvento><e101101><xDesc>Cancelamento de NFS-e</xDesc></e101101></infEvento></evento>`
  const manifestation = `<evento><infEvento><e202201><xDesc>Confirmacao</xDesc></e202201></infEvento></evento>`

  it('is true when the list carries a 101101 event', () => {
    const body = JSON.stringify({
      eventos: [
        { arquivoXml: pack(manifestation) },
        { arquivoXml: pack(cancellation) },
      ],
    })
    expect(hasCancellationEvent(body)).toBe(true)
  })

  it('is true for a bare xml body with the cancellation event', () => {
    expect(hasCancellationEvent(cancellation)).toBe(true)
  })

  it('is false for a list with only other events', () => {
    const body = JSON.stringify({
      eventos: [{ arquivoXml: pack(manifestation) }],
    })
    expect(hasCancellationEvent(body)).toBe(false)
  })

  it('is false for an empty list', () => {
    expect(hasCancellationEvent(JSON.stringify({ eventos: [] }))).toBe(false)
  })

  it('is false for an empty body', () => {
    expect(hasCancellationEvent('')).toBe(false)
  })

  it('is false for a body that is not json or xml', () => {
    expect(hasCancellationEvent('not a list')).toBe(false)
  })

  it('is false for an event code that merely starts with 101101', () => {
    expect(hasCancellationEvent('<evento><e1011019/></evento>')).toBe(false)
    const body = JSON.stringify({
      eventos: [{ arquivoXml: pack('<evento><e1011019/></evento>') }],
    })
    expect(hasCancellationEvent(body)).toBe(false)
  })
})

describe('readDpsAnswer (criterion 15)', () => {
  it('reads the NFS-e envelope into the key and the nota', () => {
    const body = JSON.stringify({
      chaveAcesso: ACCESS_KEY,
      nfseXmlGZipB64: pack(NFSE_XML),
    })
    expect(readDpsAnswer(body)).toEqual({
      accessKey: ACCESS_KEY,
      nfse: { accessKey: ACCESS_KEY, number: '123', xml: NFSE_XML },
    })
  })

  it('reads an answer that carries only the access key', () => {
    const body = JSON.stringify({ chaveAcesso: ACCESS_KEY })
    expect(readDpsAnswer(body)).toEqual({ accessKey: ACCESS_KEY, nfse: null })
  })

  it('reads an object with neither as no key and no nota', () => {
    expect(readDpsAnswer('{}')).toEqual({ accessKey: null, nfse: null })
  })

  it.each(['', 'not json', '[]', '"text"', 'null', '42'])(
    'throws on a body that is not a JSON object (%j)',
    body => {
      expect(readDpsAnswer).toBeTypeOf('function')
      expect(throwsOf(() => readDpsAnswer(body))).toBeInstanceOf(Error)
    },
  )

  it('does not echo the body when it throws', () => {
    const body = `<html>${BODY_MARKER}</html>`
    expect(readDpsAnswer).toBeTypeOf('function')
    expect(throwsOf(() => readDpsAnswer(body))).toBeInstanceOf(Error)
    expect(messageOf(() => readDpsAnswer(body))).not.toContain(BODY_MARKER)
  })
})
