import QRCode from 'qrcode'
import { extractTextItems, getDocumentProxy } from 'unpdf'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderDanfse, toDanfseData } from '@/invoices/sefin/danfse'

const KEY = '35262911222333000181000000000000000000000000000001'
const NO = { cancelled: false }

function note(body: string): string {
  return `<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse"><infNFSe Id="NFS${KEY}">${body}</infNFSe></NFSe>`
}

async function textOf(pdf: Uint8Array): Promise<string> {
  const proxy = await getDocumentProxy(new Uint8Array(pdf), { verbosity: 0 })
  const { items } = await extractTextItems(proxy)
  return items
    .flat()
    .map(item => item.str)
    .join('\n')
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('a note with almost nothing in it', () => {
  it('reads dashes and blanks instead of throwing', async () => {
    const data = await toDanfseData('<NFSe></NFSe>', NO)
    expect(data).toMatchObject({
      accessKey: '',
      number: '',
      issuedAt: '-',
      competence: '-',
      issuerTaxId: '-',
      takerName: 'Tomador não identificado',
      serviceAmount: '-',
      issRate: '-',
      approxTaxes: '',
      ibsCbs: null,
      qrDataUri: null,
    })
  })

  it('still renders, saying the QR is unavailable', async () => {
    const text = await textOf(await renderDanfse('<NFSe></NFSe>', NO))
    expect(text).toContain('QR indisponível')
  })
})

describe('reading the fields', () => {
  it('formats a CPF taker, the competence and the declared rate', async () => {
    const data = await toDanfseData(
      note(
        '<dhProc>2026-03-10T10:45:20-03:00</dhProc><DPS><infDPS><dCompet>2026-03-01</dCompet>' +
          '<toma><CPF>12345678909</CPF></toma><pAliq>2.00</pAliq></infDPS></DPS>',
      ),
      NO,
    )
    expect(data.takerTaxId).toBe('123.456.789-09')
    expect(data.competence).toBe('03/2026')
    expect(data.issRate).toBe('2,00%')
  })

  it('keeps values it cannot format as they came', async () => {
    const data = await toDanfseData(
      note(
        '<dhProc>soon</dhProc><dCompet>march</dCompet><emit><CNPJ>123</CNPJ></emit>' +
          '<vServ>abc</vServ>',
      ),
      NO,
    )
    expect(data.issuedAt).toBe('soon')
    expect(data.competence).toBe('march')
    expect(data.issuerTaxId).toBe('123')
    expect(data.serviceAmount).toBe('-')
  })

  it('prints only the rate when the service amount is missing', async () => {
    const data = await toDanfseData(note('<pTotTribSN>6.54</pTotTribSN>'), NO)
    expect(data.approxTaxes).toBe('6,54%')
  })

  it('labels the ISS as withheld when the taker retains it', async () => {
    const text = await textOf(
      await renderDanfse(note('<tpRetISSQN>2</tpRetISSQN>'), NO),
    )
    expect(text).toContain('ISS retido')
  })
})

describe('text with XML entities', () => {
  it('prints the characters the entities stand for', async () => {
    const data = await toDanfseData(
      note(
        '<emit><xNome>Silva &amp; Filhos Ltda</xNome></emit>' +
          '<toma><xNome>Caf&#233; Exemplo &#xE9; &quot;Ltda&quot;</xNome></toma>' +
          '<xDescServ>Consultoria &lt;mensal&gt; &apos;web&apos; &copy;</xDescServ>',
      ),
      NO,
    )
    expect(data.issuerName).toBe('Silva & Filhos Ltda')
    expect(data.takerName).toBe('Café Exemplo é "Ltda"')
    expect(data.serviceDescription).toBe("Consultoria <mensal> 'web' &copy;")
  })
})

describe('an IBSCBS group with parts missing', () => {
  it('totals the IBS alone and dashes the groups it lacks', async () => {
    const data = await toDanfseData(
      note(
        '<IBSCBS><totCIBS><gIBS><vIBSTot>8.31</vIBSTot></gIBS></totCIBS></IBSCBS>',
      ),
      NO,
    )
    expect(data.ibsCbs?.taxesTotal).toContain('8,31')
    expect(data.ibsCbs?.cbsAmount).toBe('-')
    expect(data.ibsCbs?.codes).toBe('- / -')
  })

  it('totals the CBS alone', async () => {
    const data = await toDanfseData(
      note(
        '<IBSCBS><totCIBS><gCBS><vCBS>64.13</vCBS></gCBS></totCIBS></IBSCBS>',
      ),
      NO,
    )
    expect(data.ibsCbs?.taxesTotal).toContain('64,13')
  })

  it('reads the declared codes from the DPS and an empty group as dashes', async () => {
    const data = await toDanfseData(
      note(
        '<IBSCBS></IBSCBS><DPS><IBSCBS><CST>000</CST><cClassTrib>000001</cClassTrib>' +
          '<cIndOp>100301</cIndOp></IBSCBS></DPS>',
      ),
      NO,
    )
    expect(data.ibsCbs).toMatchObject({
      codes: '000 / 000001',
      operationCode: '100301',
      totalWithTaxes: '-',
      rateReductions: '- / - / -',
    })
  })

  it('prints the reductions it was given', async () => {
    const data = await toDanfseData(
      note(
        '<IBSCBS><valores><uf><pRedAliqUF>10.00</pRedAliqUF></uf></valores></IBSCBS>',
      ),
      NO,
    )
    expect(data.ibsCbs?.rateReductions).toBe('10,00% / - / -')
  })
})

describe('a QR that cannot be drawn', () => {
  it('reports the failure and renders the note without it', async () => {
    vi.spyOn(QRCode, 'toDataURL').mockRejectedValueOnce(new Error('qr broke'))
    const report = vi.fn()
    const data = await toDanfseData(note(''), { cancelled: false, report })
    expect(data.qrDataUri).toBeNull()
    expect(report).toHaveBeenCalledWith(expect.any(Error), 'DANFSe QR code')
  })
})
