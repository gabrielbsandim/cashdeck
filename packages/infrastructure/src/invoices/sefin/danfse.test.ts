import { describe, expect, it } from 'vitest'
import { extractTextItems, getDocumentProxy } from 'unpdf'
import {
  CONSULTA_URL,
  renderDanfse,
  toDanfseData,
} from '@/invoices/sefin/danfse'

const ACCESS_KEY = '35262911222333000181000000000000000000000000000001'
const NS = 'xmlns="http://www.sped.fazenda.gov.br/nfse"'

const TAKER =
  '<toma><CNPJ>11444777000161</CNPJ><xNome>Cliente Exemplo Ltda</xNome></toma>'

const IBSCBS_FULL =
  '<IBSCBS><cLocalidadeIncid>3509502</cLocalidadeIncid>' +
  '<xLocalidadeIncid>Campinas</xLocalidadeIncid>' +
  '<valores><vBC>11875.00</vBC>' +
  '<uf><pIBSUF>0.10</pIBSUF><pAliqEfetUF>0.04</pAliqEfetUF></uf>' +
  '<mun><pIBSMun>0.05</pIBSMun><pAliqEfetMun>0.03</pAliqEfetMun></mun>' +
  '<fed><pCBS>0.90</pCBS><pAliqEfetCBS>0.54</pAliqEfetCBS></fed>' +
  '</valores><totCIBS><vTotNF>11947.44</vTotNF>' +
  '<gIBS><vIBSTot>8.31</vIBSTot><gIBSUFTot><vIBSUF>4.75</vIBSUF></gIBSUFTot>' +
  '<gIBSMunTot><vIBSMun>3.56</vIBSMun></gIBSMunTot></gIBS>' +
  '<gCBS><vCBS>64.13</vCBS></gCBS></totCIBS></IBSCBS>'

const IBSCBS_SPARSE =
  '<IBSCBS><totCIBS><vTotNF>11875.00</vTotNF></totCIBS></IBSCBS>'

type Fields = Record<string, string>

// The emit CNPJ and the prest CNPJ both precede toma, so reading a tax id by
// position or by name across the document finds the wrong party.
function nfseXml(
  overrides: Fields = {},
  taker: string = TAKER,
  extra = '',
): string {
  const dps: Fields = {
    xDescServ: 'Software development',
    cTribNac: '010101',
    vServ: '12500.00',
    ...(overrides.pTotTribSN ? { pTotTribSN: overrides.pTotTribSN } : {}),
  }
  const tags = (fields: Fields) =>
    Object.entries(fields)
      .map(([name, value]) => `<${name}>${value}</${name}>`)
      .join('')
  return (
    `<?xml version="1.0" encoding="UTF-8"?><NFSe ${NS}>` +
    `<infNFSe Id="NFS${ACCESS_KEY}">` +
    `<nNFSe>${overrides.nNFSe ?? '128'}</nNFSe>` +
    `<dhProc>2026-03-10T10:45:20-03:00</dhProc>` +
    `<emit><CNPJ>11222333000181</CNPJ><xNome>Servicos Exemplo Ltda</xNome></emit>` +
    `<valores><vBC>12500.00</vBC><pAliqAplic>5.00</pAliqAplic>` +
    `<vISSQN>625.00</vISSQN><vLiq>11875.00</vLiq></valores>${extra}` +
    `<DPS><infDPS Id="DPS${ACCESS_KEY.slice(0, 42)}">` +
    `<tpAmb>${overrides.tpAmb ?? '1'}</tpAmb>` +
    `<prest><CNPJ>11222333000181</CNPJ></prest>${taker}` +
    `<serv>${tags(dps)}</serv>` +
    `<valores><trib><tribMun><tpRetISSQN>${overrides.tpRetISSQN ?? '1'}</tpRetISSQN></tribMun></trib></valores>` +
    `</infDPS></DPS></infNFSe></NFSe>`
  )
}

async function textOf(pdf: Uint8Array): Promise<string> {
  const proxy = await getDocumentProxy(new Uint8Array(pdf), { verbosity: 0 })
  const { items } = await extractTextItems(proxy)
  return items
    .flat()
    .map(item => item.str)
    .join('\n')
}

const render = async (
  xml: string,
  options: { cancelled: boolean } = { cancelled: false },
) => textOf(await renderDanfse(xml, options))

describe('criterion 6: CONSULTA_URL', () => {
  it('points at the consulta publica with no query string', () => {
    expect(CONSULTA_URL).toBe('https://www.nfse.gov.br/consultapublica')
  })
})

describe('criterion 6: toDanfseData', () => {
  it('reads the access key from infNFSe@Id without the NFS prefix', async () => {
    const data = await toDanfseData(nfseXml(), { cancelled: false })
    expect(data.accessKey).toBe(ACCESS_KEY)
  })

  it('reads the number, the processing date and the amounts', async () => {
    const data = await toDanfseData(nfseXml(), { cancelled: false })
    expect(data.number).toBe('128')
    expect(data.issuedAt).toContain('10/03/2026')
    expect(data.serviceAmount).toContain('12.500,00')
    expect(data.issAmount).toContain('625,00')
    expect(data.netAmount).toContain('11.875,00')
  })

  it('reads the retention type of the ISSQN', async () => {
    const own = await toDanfseData(nfseXml(), { cancelled: false })
    const withheld = await toDanfseData(nfseXml({ tpRetISSQN: '2' }), {
      cancelled: false,
    })
    expect(own.issWithheld).toBe(false)
    expect(withheld.issWithheld).toBe(true)
  })

  it('reads the emitter and the taker each from their own group', async () => {
    const data = await toDanfseData(nfseXml(), { cancelled: false })
    expect(data.issuerName).toBe('Servicos Exemplo Ltda')
    expect(data.issuerTaxId).toBe('11.222.333/0001-81')
    expect(data.takerName).toBe('Cliente Exemplo Ltda')
    expect(data.takerTaxId).toBe('11.444.777/0001-61')
  })

  it('never reads the emitter CNPJ as the taker tax id when there is no taker', async () => {
    const data = await toDanfseData(nfseXml({}, ''), { cancelled: false })
    expect(data.takerTaxId).not.toContain('11.222.333/0001-81')
    expect(data.takerTaxId).toBe('-')
    expect(data.issuerTaxId).toBe('11.222.333/0001-81')
  })
})

describe('criterion 6: renderDanfse', () => {
  it('returns a PDF whose text holds the number and the access key', async () => {
    const pdf = await renderDanfse(nfseXml(), { cancelled: false })
    expect(new TextDecoder().decode(pdf.slice(0, 4))).toBe('%PDF')
    const text = await textOf(pdf)
    expect(text).toContain('128')
    expect(text.replace(/\s/g, '')).toContain(ACCESS_KEY)
  })

  it('prints CANCELADA only when cancelled', async () => {
    expect(await render(nfseXml())).not.toContain('CANCELADA')
    expect(await render(nfseXml(), { cancelled: true })).toContain('CANCELADA')
  })

  it('prints a note with an empty taker without throwing', async () => {
    const text = await render(nfseXml({}, ''))
    expect(text).toContain('128')
  })
})

describe('criterion 10: IBS and CBS', () => {
  it('has no ibsCbs and prints no block for a note without the group', async () => {
    const data = await toDanfseData(nfseXml(), { cancelled: false })
    expect(data.ibsCbs).toBeNull()
    const text = await render(nfseXml())
    expect(text).not.toContain('IBS')
    expect(text).not.toContain('CBS')
  })

  it('prints the IBS and CBS amounts and the total when the group is present', async () => {
    const xml = nfseXml({}, TAKER, IBSCBS_FULL)
    const data = await toDanfseData(xml, { cancelled: false })
    expect(data.ibsCbs).not.toBeNull()
    const text = await render(xml)
    expect(text).toContain('IBS')
    expect(text).toContain('CBS')
    expect(text).toContain('8,31')
    expect(text).toContain('64,13')
    expect(text).toContain('11.947,44')
  })

  it('prints a dash for a field the note left out', async () => {
    const data = await toDanfseData(nfseXml({}, TAKER, IBSCBS_SPARSE), {
      cancelled: false,
    })
    expect(data.ibsCbs).toMatchObject({
      ibsAmount: '-',
      cbsAmount: '-',
      taxesTotal: '-',
    })
    expect(data.ibsCbs?.totalWithTaxes).toContain('11.875,00')
  })
})

describe('criterion 11: stamps and approximate taxes', () => {
  it('stamps SEM VALIDADE on an homologation note (tpAmb 2)', async () => {
    expect(await render(nfseXml({ tpAmb: '2' }))).toContain('SEM VALIDADE')
  })

  it('does not stamp a production note (tpAmb 1)', async () => {
    expect(await render(nfseXml({ tpAmb: '1' }))).not.toContain('SEM VALIDADE')
  })

  it('prints the approximate taxes of the embedded DPS pTotTribSN', async () => {
    const xml = nfseXml({ pTotTribSN: '6.54' })
    const data = await toDanfseData(xml, { cancelled: false })
    expect(data.approxTaxes).toContain('817,50')
    expect(data.approxTaxes).toContain('6,54')
    expect(await render(xml)).toContain('817,50')
  })

  it('omits the approximate taxes line when the DPS has no pTotTribSN', async () => {
    const data = await toDanfseData(nfseXml(), { cancelled: false })
    expect(data.approxTaxes).toBe('')
    expect(await render(nfseXml())).not.toContain('12.741')
  })
})
