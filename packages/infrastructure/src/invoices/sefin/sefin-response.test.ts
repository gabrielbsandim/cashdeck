import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  hasCancellationEvent,
  readDistribution,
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

const COMPANY = '11222333000181'
const OTHER_COMPANY = '99888777000166'
const TAKER_CNPJ = '11444777000161'
const TAKER_CPF = '52998224725'
const NS = 'http://www.sped.fazenda.gov.br/nfse'
const DPS_ID = `DPS35503082${COMPANY}00001000000000000001`
const ABROAD_END =
  '<end><endExt><cPais>US</cPais><cEndPost>10001</cEndPost><xCidade>Springfield</xCidade><xEstProvReg>IL</xEstProvReg></endExt><xLgr>Main St</xLgr><nro>100</nro></end>'

function keyOf(seed: number): string {
  return String(seed).padStart(50, '0')
}

type NoteOptions = {
  number?: string | null
  competence?: string | null
  amount?: string | null
  issuer?: string
  provider?: string
  emit?: string
  taxIssued?: string
  toma?: string | null
  end?: string
  infDpsId?: string | null
  issuedAt?: string | null
  tribNac?: string | null
  description?: string | null
}

function noteXml(key: string, options: NoteOptions = {}): string {
  const {
    number = '7',
    competence = '2026-11-01',
    amount = '20505.80',
    issuer = COMPANY,
    provider = issuer,
    emit = `<CNPJ>${issuer}</CNPJ>`,
    taxIssued = '1',
    toma = `<CNPJ>${TAKER_CNPJ}</CNPJ><xNome>FICTIONAL BUYER SA</xNome>`,
    end = '<end/>',
    infDpsId = DPS_ID,
    issuedAt = '2026-11-03T14:22:05-03:00',
    tribNac = '010101',
    description = 'Software development services',
  } = options
  const tomaXml = toma === null ? '' : `<toma>${toma}${end}</toma>`
  const dpsAttr = infDpsId === null ? '' : ` Id="${infDpsId}"`
  const compet = competence === null ? '' : `<dCompet>${competence}</dCompet>`
  const serv = amount === null ? '' : `<vServ>${amount}</vServ>`
  const emitted = issuedAt === null ? '' : `<dhEmi>${issuedAt}</dhEmi>`
  const code = tribNac === null ? '' : `<cTribNac>${tribNac}</cTribNac>`
  const desc =
    description === null ? '' : `<xDescServ>${description}</xDescServ>`
  const num = number === null ? '' : `<nNFSe>${number}</nNFSe>`
  return `<?xml version="1.0" encoding="UTF-8"?><NFSe versao="1.01" xmlns="${NS}"><infNFSe Id="NFS${key}">${num}<emit>${emit}<xNome>FICTIONAL ISSUER LTDA</xNome></emit><valores><vLiq>1.00</vLiq></valores><DPS versao="1.01"><infDPS${dpsAttr}><tpAmb>1</tpAmb>${emitted}${compet}<prest><CNPJ>${provider}</CNPJ></prest>${tomaXml}<serv><cServ>${code}${desc}</cServ></serv><valores><vServPrest>${serv}</vServPrest><trib><tribMun><tribISSQN>${taxIssued}</tribISSQN></tribMun></trib></valores></infDPS></DPS></infNFSe><Signature/></NFSe>`
}

function eventXml(cancelledKey: string, element: string): string {
  return `<evento versao="1.01" xmlns="${NS}"><infEvento Id="EVT1"><pedRegEvento><infPedReg><chNFSe>${cancelledKey}</chNFSe><${element}><xDesc>x</xDesc></${element}></infPedReg></pedRegEvento></infEvento></evento>`
}

type Doc = { nsu: number; key?: string; type: 'NFSE' | 'EVENTO'; xml: string }

function lot(docs: Doc[], status = 'DOCUMENTOS_LOCALIZADOS'): string {
  return JSON.stringify({
    TipoConsulta: 'CnpjBase',
    StatusProcessamento: status,
    LoteDFe: docs.map(doc => ({
      NSU: doc.nsu,
      ChaveAcesso: doc.key ?? keyOf(doc.nsu),
      TipoDocumento: doc.type,
      ArquivoXml: pack(doc.xml),
      DataHoraGeracao: '2026-01-05T12:22:32.947',
    })),
    Alertas: [],
    Erros: [],
  })
}

const note = (nsu: number, options?: NoteOptions): Doc => ({
  nsu,
  type: 'NFSE',
  xml: noteXml(keyOf(nsu), options),
})

describe('readDistribution (S1 behaviours)', () => {
  it('1: lastNsu is the highest NSU in the lot, whatever the order', () => {
    const body = lot([note(12), note(30), note(21)])
    expect(readDistribution(200, body, COMPANY, 11).lastNsu).toBe(30)
  })

  it('2: an own note becomes a note with its fields', () => {
    const body = lot([note(5)])
    expect(readDistribution(200, body, COMPANY, 4).notes).toEqual([
      {
        accessKey: keyOf(5),
        number: '7',
        competence: '2026-11',
        brlCents: 2050580,
        isExport: false,
        issuedOn: '2026-11-03',
        serviceCode: '01.01',
        description: 'Software development services',
        dpsId: DPS_ID,
        foreign: null,
        taker: {
          name: 'FICTIONAL BUYER SA',
          taxId: TAKER_CNPJ,
          country: 'BR',
          address: null,
        },
      },
    ])
  })

  it('2: reads the taker name from toma and never from emit', () => {
    const [only] = readDistribution(200, lot([note(5)]), COMPANY, 4).notes
    expect(only?.taker.name).toBe('FICTIONAL BUYER SA')
  })

  it('2: a CPF taker keeps its CPF', () => {
    const toma = `<CPF>${TAKER_CPF}</CPF><xNome>FICTIONAL PERSON</xNome>`
    const [only] = readDistribution(
      200,
      lot([note(5, { toma })]),
      COMPANY,
      4,
    ).notes
    expect(only?.taker).toEqual({
      name: 'FICTIONAL PERSON',
      taxId: TAKER_CPF,
      country: 'BR',
      address: null,
    })
  })

  it('2: a foreign taker keeps its NIF', () => {
    const toma = '<NIF>PT123456789</NIF><xNome>FICTIONAL ABROAD INC</xNome>'
    const [only] = readDistribution(
      200,
      lot([note(5, { toma, end: ABROAD_END })]),
      COMPANY,
      4,
    ).notes
    expect(only?.taker).toEqual({
      name: 'FICTIONAL ABROAD INC',
      taxId: 'PT123456789',
      country: 'US',
      address: null,
    })
  })

  it('2: cNaoNIF leaves the tax id null and keeps the name', () => {
    const toma = '<cNaoNIF>2</cNaoNIF><xNome>FICTIONAL ABROAD INC</xNome>'
    const [only] = readDistribution(
      200,
      lot([note(5, { toma, end: ABROAD_END })]),
      COMPANY,
      4,
    ).notes
    expect(only?.taker).toEqual({
      name: 'FICTIONAL ABROAD INC',
      taxId: null,
      country: 'US',
      address: null,
    })
  })

  it('2: an absent toma leaves the tax id null', () => {
    const [only] = readDistribution(
      200,
      lot([note(5, { toma: null })]),
      COMPANY,
      4,
    ).notes
    expect(only?.taker.taxId).toBeNull()
  })

  it('1: reads the DPS id from the infDPS Id attribute', () => {
    const [only] = readDistribution(200, lot([note(5)]), COMPANY, 4).notes
    expect(only?.dpsId).toBe(DPS_ID)
    expect(DPS_ID).toMatch(/^DPS\d{42}$/)
  })

  it('1: keeps the letters of an alphanumeric CNPJ in the DPS id', () => {
    const lettered = `DPS35503082${'12ABC34501DE35'}00001${'0'.repeat(14)}7`
    const body = lot([note(5, { infDpsId: lettered })])
    const [only] = readDistribution(200, body, COMPANY, 4).notes
    expect(only?.dpsId).toBe(lettered)
  })

  it('1: a note with no infDPS Id has a null DPS id and does not throw', () => {
    const body = lot([note(5, { infDpsId: null })])
    const [only] = readDistribution(200, body, COMPANY, 4).notes
    expect(only?.dpsId).toBeNull()
  })

  it.each([
    ['too short', `DPS${'1'.repeat(41)}`],
    ['too long', `DPS${'1'.repeat(43)}`],
    ['with a lower-case letter', `DPS${'1'.repeat(41)}a`],
    ['without the prefix', '1'.repeat(45)],
    ['lower case prefix', `dps${'1'.repeat(42)}`],
    ['padded with a space', ` DPS${'1'.repeat(42)}`],
    ['empty', ''],
  ])('1: a malformed infDPS Id (%s) is a null DPS id', (_, infDpsId) => {
    const body = lot([note(5, { infDpsId })])
    const [only] = readDistribution(200, body, COMPANY, 4).notes
    expect(only?.dpsId).toBeNull()
  })

  it('1: the DPS id is the attribute, not an Id on another element', () => {
    const other = `DPS${'9'.repeat(42)}`
    const xml = noteXml(keyOf(5), { infDpsId: null }).replace(
      '<tpAmb>',
      `<tpAmb Id="${other}">`,
    )
    const body = lot([{ nsu: 5, type: 'NFSE', xml }])
    const [only] = readDistribution(200, body, COMPANY, 4).notes
    expect(only?.dpsId).toBeNull()
  })

  it('2: a taker with NIF and endExt cPais US is country US with the NIF', () => {
    const toma = '<NIF>US123456789</NIF><xNome>FICTIONAL ABROAD INC</xNome>'
    const [only] = readDistribution(
      200,
      lot([note(5, { toma, end: ABROAD_END })]),
      COMPANY,
      4,
    ).notes
    expect(only?.taker.country).toBe('US')
    expect(only?.taker.taxId).toBe('US123456789')
  })

  it('reads the whole foreign address, or none when a part is missing', () => {
    const toma = '<NIF>US123456789</NIF><xNome>FICTIONAL ABROAD INC</xNome>'
    const full = ABROAD_END.replace(
      '</end>',
      '<xCpl>Suite 5</xCpl><xBairro>A &amp; B</xBairro></end>',
    )
    const addressOf = (end: string) =>
      readDistribution(200, lot([note(5, { toma, end })]), COMPANY, 4).notes[0]
        ?.taker.address
    expect(addressOf(full)).toEqual({
      street: 'Main St',
      number: '100',
      complement: 'Suite 5',
      district: 'A & B',
      city: 'Springfield',
      state: 'IL',
      postalCode: '10001',
    })
    expect(addressOf(ABROAD_END)).toBeNull()
  })

  it.each([
    ['220', '2399.00', { currency: 'USD', cents: 239900 }],
    ['470', '2399.00', null],
    ['220', '0.00', null],
  ])('reads currency %s and %s as %j', (code, amount, foreign) => {
    const trade = `<comExt><tpMoeda>${code}</tpMoeda><vFatura>${amount}</vFatura></comExt></serv>`
    const xml = noteXml(keyOf(5)).replace('</serv>', trade)
    const body = lot([{ nsu: 5, type: 'NFSE', xml }])
    expect(readDistribution(200, body, COMPANY, 4).notes[0]?.foreign).toEqual(
      foreign,
    )
  })

  it('2: a CNPJ taker is BR even when an endExt names another country', () => {
    const [only] = readDistribution(
      200,
      lot([note(5, { end: ABROAD_END })]),
      COMPANY,
      4,
    ).notes
    expect(only?.taker.country).toBe('BR')
  })

  it('2: a CPF taker is BR', () => {
    const toma = `<CPF>${TAKER_CPF}</CPF><xNome>FICTIONAL PERSON</xNome>`
    const [only] = readDistribution(
      200,
      lot([note(5, { toma })]),
      COMPANY,
      4,
    ).notes
    expect(only?.taker.country).toBe('BR')
  })

  it('2: a note with no toma block is BR', () => {
    const [only] = readDistribution(
      200,
      lot([note(5, { toma: null })]),
      COMPANY,
      4,
    ).notes
    expect(only?.taker.country).toBe('BR')
  })

  it.each([
    [
      'a NIF and no endExt',
      '<NIF>PT123456789</NIF><xNome>ABROAD</xNome>',
      '<end/>',
    ],
    ['no id and no endExt', '<xNome>ABROAD</xNome>', '<end/>'],
    ['no id and no end', '<xNome>ABROAD</xNome>', ''],
    [
      'a lower case cPais',
      '<NIF>PT123456789</NIF><xNome>ABROAD</xNome>',
      '<end><endExt><cPais>us</cPais></endExt></end>',
    ],
    [
      'a three letter cPais',
      '<NIF>PT123456789</NIF><xNome>ABROAD</xNome>',
      '<end><endExt><cPais>USA</cPais></endExt></end>',
    ],
    [
      'an empty cPais',
      '<NIF>PT123456789</NIF><xNome>ABROAD</xNome>',
      '<end><endExt><cPais></cPais></endExt></end>',
    ],
  ])('2: a toma with %s throws naming the NSU', (_, toma, end) => {
    const body = lot([note(731, { toma, end })])
    expect(messageOf(() => readDistribution(200, body, COMPANY, 4))).toContain(
      '731',
    )
  })

  it('2: tribISSQN 3 is an export and 1 is not', () => {
    const body = lot([note(5, { taxIssued: '3' }), note(6, { taxIssued: '1' })])
    const notes = readDistribution(200, body, COMPANY, 4).notes
    expect(notes.map(n => n.isExport)).toEqual([true, false])
  })

  it('3: a note the company took is left out but its NSU counts', () => {
    const body = lot([note(5), note(9, { issuer: OTHER_COMPANY })])
    const result = readDistribution(200, body, COMPANY, 4)
    expect(result.notes.map(n => n.accessKey)).toEqual([keyOf(5)])
    expect(result.lastNsu).toBe(9)
  })

  it.each(['e101101', 'e105102', 'e105104', 'e305101'])(
    '4: an event holding %s cancels the key in its chNFSe',
    element => {
      const target = keyOf(777)
      const body = lot([
        {
          nsu: 8,
          key: keyOf(888),
          type: 'EVENTO',
          xml: eventXml(target, element),
        },
      ])
      const result = readDistribution(200, body, COMPANY, 7)
      expect(result.cancelledKeys).toEqual([target])
      expect(result.lastNsu).toBe(8)
    },
  )

  it('4: an event of another kind adds nothing', () => {
    const body = lot([
      { nsu: 8, type: 'EVENTO', xml: eventXml(keyOf(777), 'e202201') },
    ])
    const result = readDistribution(200, body, COMPANY, 7)
    expect(result.cancelledKeys).toEqual([])
    expect(result.lastNsu).toBe(8)
  })

  it('5: a 404 with E2220 and no documents keeps the NSU asked', () => {
    const body = JSON.stringify({
      StatusProcessamento: 'NENHUM_DOCUMENTO_LOCALIZADO',
      Erros: [{ Codigo: 'E2220' }],
    })
    expect(readDistribution(404, body, COMPANY, 12)).toEqual({
      lastNsu: 12,
      notes: [],
      cancelledKeys: [],
    })
  })

  it('5: a 404 with an empty body keeps the NSU asked', () => {
    expect(readDistribution(404, '', COMPANY, 12)).toEqual({
      lastNsu: 12,
      notes: [],
      cancelledKeys: [],
    })
  })

  it('6: a REJEICAO names the NSU, the code and the description, not the body', () => {
    const body = JSON.stringify({
      StatusProcessamento: 'REJEICAO',
      Erros: [{ Codigo: 'E1234', Descricao: 'Certificate refused' }],
      Extra: BODY_MARKER,
    })
    const message = messageOf(() => readDistribution(200, body, COMPANY, 4242))
    expect(message).toContain('4242')
    expect(message).toContain('E1234')
    expect(message).toContain('Certificate refused')
    expect(message).not.toContain(BODY_MARKER)
  })

  it('6: a non-2xx status throws naming the NSU and the code, not the body', () => {
    const body = JSON.stringify({
      Erros: [{ Codigo: 'E9999', Descricao: 'Unavailable' }],
      Extra: BODY_MARKER,
    })
    const message = messageOf(() => readDistribution(500, body, COMPANY, 4242))
    expect(message).toContain('4242')
    expect(message).toContain('E9999')
    expect(message).not.toContain(BODY_MARKER)
  })

  it('6: a non-2xx status with an empty body still throws', () => {
    const error = throwsOf(() => readDistribution(503, '', COMPANY, 4242))
    expect(error).toBeInstanceOf(Error)
  })

  it('7: an ArquivoXml that does not decompress throws naming its NSU', () => {
    const body = JSON.stringify({
      StatusProcessamento: 'DOCUMENTOS_LOCALIZADOS',
      LoteDFe: [
        {
          NSU: 731,
          ChaveAcesso: keyOf(731),
          TipoDocumento: 'NFSE',
          ArquivoXml: Buffer.from(BODY_MARKER).toString('base64'),
        },
      ],
    })
    const message = messageOf(() => readDistribution(200, body, COMPANY, 700))
    expect(message).toContain('731')
    expect(message).not.toContain(BODY_MARKER)
  })

  it.each([
    ['nNFSe', { number: null }],
    ['dCompet', { competence: null }],
    ['vServ', { amount: null }],
  ] as const)(
    '7: an own note missing %s throws naming its NSU',
    (_, options) => {
      const body = lot([note(5), note(731, options)])
      const message = messageOf(() => readDistribution(200, body, COMPANY, 4))
      expect(message).toContain('731')
    },
  )

  it('A1: issuedOn is the date part of dhEmi, as written with its offset', () => {
    const issuedAt = '2026-11-30T23:59:59-03:00'
    const [only] = readDistribution(
      200,
      lot([note(5, { issuedAt })]),
      COMPANY,
      4,
    ).notes
    expect(only?.issuedOn).toBe('2026-11-30')
  })

  it.each([
    ['010101', '01.01'],
    ['170201', '17.02'],
    ['070502', '07.05'],
  ])('A1: cTribNac %s is the service code %s', (tribNac, serviceCode) => {
    const [only] = readDistribution(
      200,
      lot([note(5, { tribNac })]),
      COMPANY,
      4,
    ).notes
    expect(only?.serviceCode).toBe(serviceCode)
  })

  it.each([
    ['dhEmi', { issuedAt: null }],
    ['cTribNac', { tribNac: null }],
    ['a short cTribNac', { tribNac: '010' }],
    ['xDescServ', { description: null }],
  ] as const)(
    'A1: an own note missing %s throws naming its NSU',
    (_, options) => {
      const body = lot([note(5), note(731, options)])
      expect(
        messageOf(() => readDistribution(200, body, COMPANY, 4)),
      ).toContain('731')
    },
  )

  it('A1: decodes XML entities in the description', () => {
    const description = 'A &amp; B &#233; &#xE9; &lt;x&gt; &quot;q&quot; &apos;'
    const [only] = readDistribution(
      200,
      lot([note(5, { description })]),
      COMPANY,
      4,
    ).notes
    expect(only?.description).toBe('A & B é é <x> "q" \'')
  })

  it('A1: decodes XML entities in the taker name', () => {
    const toma = `<CNPJ>${TAKER_CNPJ}</CNPJ><xNome>A &amp; B &#233;</xNome>`
    const [only] = readDistribution(
      200,
      lot([note(5, { toma })]),
      COMPANY,
      4,
    ).notes
    expect(only?.taker.name).toBe('A & B é')
  })

  it('A1: does not decode an escaped entity twice', () => {
    const description = '&amp;lt;'
    const [only] = readDistribution(
      200,
      lot([note(5, { description })]),
      COMPANY,
      4,
    ).notes
    expect(only?.description).toBe('&lt;')
  })

  it.each([
    ['16107.50', 1610750],
    ['36', 3600],
    ['0.1', 10],
    ['0.01', 1],
    ['1.15', 115],
    ['4.35', 435],
  ])('8: vServ %s is %i cents', (amount, cents) => {
    const [only] = readDistribution(
      200,
      lot([note(5, { amount })]),
      COMPANY,
      4,
    ).notes
    expect(only?.brlCents).toBe(cents)
  })

  it.each(['1.234,56', 'abc', '-5.00', '1e3', ' '])(
    '8: a malformed vServ %j throws naming its NSU',
    amount => {
      const body = lot([note(731, { amount })])
      const message = messageOf(() => readDistribution(200, body, COMPANY, 4))
      expect(message).toContain('731')
    },
  )

  it('9: reads the envelope keys case-insensitively', () => {
    const body = JSON.stringify({
      statusprocessamento: 'DOCUMENTOS_LOCALIZADOS',
      lotedfe: [
        {
          nsu: 5,
          chaveacesso: keyOf(5),
          tipodocumento: 'NFSE',
          arquivoxml: pack(noteXml(keyOf(5))),
        },
        {
          nsu: 6,
          chaveacesso: keyOf(6),
          tipodocumento: 'EVENTO',
          arquivoxml: pack(eventXml(keyOf(3), 'e101101')),
        },
      ],
    })
    const result = readDistribution(200, body, COMPANY, 4)
    expect(result.lastNsu).toBe(6)
    expect(result.notes.map(n => n.accessKey)).toEqual([keyOf(5)])
    expect(result.cancelledKeys).toEqual([keyOf(3)])
  })
})

describe('readDistribution refuses what it cannot classify', () => {
  const envelope = (fields: Record<string, unknown>) => JSON.stringify(fields)

  it('reads the issuer from emit, not prest', () => {
    const body = lot([
      note(5, { provider: OTHER_COMPANY }),
      note(6, { issuer: OTHER_COMPANY, provider: COMPANY }),
    ])
    const result = readDistribution(200, body, COMPANY, 4)
    expect(result.notes.map(n => n.accessKey)).toEqual([keyOf(5)])
  })

  it('leaves out a note issued by a person (emit CPF)', () => {
    const body = lot([note(5, { emit: `<CPF>${TAKER_CPF}</CPF>` })])
    expect(readDistribution(200, body, COMPANY, 4).notes).toEqual([])
  })

  it('throws naming the NSU when a note names no issuer', () => {
    const body = lot([note(731, { emit: '' })])
    expect(messageOf(() => readDistribution(200, body, COMPANY, 4))).toContain(
      '731',
    )
  })

  it('throws naming the NSU when a cancellation names no NFS-e', () => {
    const xml = eventXml(keyOf(3), 'e101101').replace(
      /<chNFSe>\d+<\/chNFSe>/,
      '',
    )
    const body = lot([{ nsu: 731, type: 'EVENTO', xml }])
    expect(messageOf(() => readDistribution(200, body, COMPANY, 4))).toContain(
      '731',
    )
  })

  it('reads the document kind in any casing', () => {
    const body = lot([note(5)]).replace('"NFSE"', '"nfse"')
    expect(readDistribution(200, body, COMPANY, 4).notes).toHaveLength(1)
  })

  it('throws naming the NSU on a document of an unknown kind', () => {
    const body = lot([note(731)]).replace('"NFSE"', '"PEDIDO"')
    expect(messageOf(() => readDistribution(200, body, COMPANY, 4))).toContain(
      '731',
    )
  })

  it('treats a 404 with E2230 as nothing found', () => {
    const body = envelope({ Erros: [{ Codigo: 'E2230', Descricao: 'x' }] })
    expect(readDistribution(404, body, COMPANY, 12).lastNsu).toBe(12)
  })

  it('throws on a 404 that is not the nothing-found answer', () => {
    const body = envelope({ Erros: [{ Codigo: 'E0001', Descricao: 'Route' }] })
    expect(messageOf(() => readDistribution(404, body, COMPANY, 12))).toContain(
      'E0001',
    )
  })

  it.each([
    ['a page that is not JSON', '<html>maintenance</html>'],
    [
      'an unknown status',
      envelope({ StatusProcessamento: 'OUTRO', LoteDFe: [] }),
    ],
    [
      'a lot that is not a list',
      envelope({ StatusProcessamento: 'DOCUMENTOS_LOCALIZADOS' }),
    ],
  ])('throws on a 200 with %s', (_, body) => {
    expect(messageOf(() => readDistribution(200, body, COMPANY, 7))).toContain(
      '7',
    )
  })

  it('stays linear on a document of unclosed tags', () => {
    const toma = '<toma>'.repeat(200_000)
    const body = lot([
      note(5, { toma: null }),
      {
        nsu: 6,
        type: 'NFSE',
        xml: noteXml(keyOf(6), { toma: null }).replace('<serv/>', toma),
      },
    ])
    const started = Date.now()
    readDistribution(200, body, COMPANY, 4)
    expect(Date.now() - started).toBeLessThan(1000)
  })
})
