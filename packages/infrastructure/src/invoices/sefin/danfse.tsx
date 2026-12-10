import {
  Document,
  Image,
  Page,
  StyleSheet,
  Text,
  View,
  renderToBuffer,
} from '@react-pdf/renderer'
import QRCode from 'qrcode'

// The printed form of an NFS-e, which the emitter renders since NT 008/2026.
// It follows the prescribed blocks, not the reference renderings pixel by pixel.

export type DanfseOptions = {
  cancelled: boolean
  report?: (error: unknown, context: string) => void
}

export type DanfseIbsCbs = {
  codes: string
  operationCode: string
  incidenceCity: string
  calculationBase: string
  rateReductions: string
  ibsRates: string
  cityEffectiveRate: string
  cityAmount: string
  stateEffectiveRate: string
  stateAmount: string
  ibsAmount: string
  cbsRate: string
  cbsEffectiveRate: string
  cbsAmount: string
  taxesTotal: string
  totalWithTaxes: string
}

export type DanfseData = {
  accessKey: string
  number: string
  series: string
  issuedAt: string
  competence: string
  cancelled: boolean
  // NT 008/2026 requires the "no legal value" stamp on a restricted note.
  homologation: boolean
  issuerName: string
  issuerTaxId: string
  issuerCityCode: string
  takerName: string
  takerTaxId: string
  serviceCity: string
  serviceDescription: string
  serviceCode: string
  serviceAmount: string
  deductionAmount: string
  calculationBase: string
  issRate: string
  issAmount: string
  issWithheld: boolean
  netAmount: string
  // Lei 12.741/2012: pTotTribSN of the embedded DPS applied to the service.
  approxTaxes: string
  ibsCbs: DanfseIbsCbs | null
  qrDataUri: string | null
}

// NT 008/2026: a field the XML left out prints a dash.
const EMPTY = '-'

// The consulta is gated by a captcha and takes no key in the URL, so the QR
// carries the key and this address is printed beside it.
export const CONSULTA_URL = 'https://www.nfse.gov.br/consultapublica'

const styles = StyleSheet.create({
  page: {
    padding: 28,
    fontFamily: 'Helvetica',
    fontSize: 7,
    color: '#000000',
  },
  header: { flexDirection: 'row', borderWidth: 0.5, borderColor: '#000000' },
  headerIdentity: { flex: 1, padding: 6 },
  headerQr: {
    width: 78,
    alignItems: 'center',
    justifyContent: 'center',
    borderLeftWidth: 0.5,
    borderLeftColor: '#000000',
    padding: 4,
  },
  title: { fontSize: 11, fontFamily: 'Helvetica-Bold' },
  subtitle: { fontSize: 8, marginTop: 2 },
  block: {
    borderWidth: 0.5,
    borderColor: '#000000',
    borderTopWidth: 0,
    padding: 6,
  },
  blockTitle: {
    fontSize: 6,
    fontFamily: 'Helvetica-Bold',
    marginBottom: 3,
    letterSpacing: 0.4,
  },
  row: { flexDirection: 'row' },
  rowSpaced: { flexDirection: 'row', marginTop: 3 },
  field: { flex: 1, paddingRight: 6 },
  label: { fontSize: 6, color: '#333333' },
  value: { fontSize: 7, marginTop: 1 },
  valueStrong: { fontSize: 7, marginTop: 1, fontFamily: 'Helvetica-Bold' },
  description: { fontSize: 7, marginTop: 2, lineHeight: 1.3 },
  totalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 4,
    paddingTop: 4,
    borderTopWidth: 0.5,
    borderTopColor: '#000000',
  },
  totalLabel: { fontSize: 8, fontFamily: 'Helvetica-Bold' },
  watermark: {
    position: 'absolute',
    top: 320,
    left: 0,
    right: 0,
    textAlign: 'center',
    fontSize: 50,
    fontFamily: 'Helvetica-Bold',
    color: '#b3b3b3',
  },
  // Smaller and higher, so a cancelled restricted note shows both stamps.
  watermarkTop: { top: 200, fontSize: 22 },
  footer: { marginTop: 6, fontSize: 6, color: '#333333', textAlign: 'center' },
  key: { fontSize: 7, marginTop: 2, fontFamily: 'Helvetica-Bold' },
  consulta: { marginTop: 2, fontSize: 5.5, color: '#333333' },
  approxTaxes: { marginTop: 3, fontSize: 6, color: '#333333' },
  qr: { width: 62, height: 62 },
})

export async function renderDanfse(
  xml: string,
  options: DanfseOptions,
): Promise<Uint8Array> {
  const data = await toDanfseData(xml, options)
  const buffer = await renderToBuffer(<DanfseDocument {...data} />)
  return new Uint8Array(buffer)
}

export async function toDanfseData(
  xml: string,
  options: DanfseOptions,
): Promise<DanfseData> {
  const accessKey = (readAttribute(xml, 'infNFSe', 'Id') ?? '').replace(
    /^NFS/,
    '',
  )
  // Each party is read inside its own group: emit, prest and toma all spell
  // the tax id CNPJ, and which of them are present varies by note.
  const issuer = readGroup(xml, 'emit') ?? ''
  const taker = readGroup(xml, 'toma') ?? ''
  const values = readNfseValues(xml)
  return {
    accessKey,
    number: readTag(xml, 'nNFSe') ?? '',
    series: readTag(xml, 'serie') ?? '',
    issuedAt: formatDateTime(readTag(xml, 'dhProc')),
    competence: formatCompetence(readTag(xml, 'dCompet')),
    // The cancellation is a separate event, so the document cannot tell it.
    cancelled: options.cancelled,
    homologation: readTag(xml, 'tpAmb') === '2',
    issuerName: readTag(issuer, 'xNome') ?? '',
    issuerTaxId: formatTaxId(readTag(issuer, 'CNPJ') ?? readTag(issuer, 'CPF')),
    issuerCityCode: readTag(xml, 'cLocEmi') ?? '',
    takerName: readTag(taker, 'xNome') ?? 'Tomador não identificado',
    takerTaxId: formatTaxId(readTag(taker, 'CNPJ') ?? readTag(taker, 'CPF')),
    serviceCity: readTag(xml, 'cLocPrestacao') ?? '',
    serviceDescription: readTag(xml, 'xDescServ') ?? '',
    serviceCode: readTag(xml, 'cTribNac') ?? '',
    serviceAmount: formatMoney(readTag(xml, 'vServ')),
    deductionAmount: formatMoney(
      readTag(xml, 'vAjusteBCISSQN') ?? readTag(xml, 'vDR'),
    ),
    calculationBase: formatMoney(readTag(values, 'vBC')),
    // pAliqAplic is the rate the city applied; pAliq is the declared one.
    issRate: formatRate(readTag(values, 'pAliqAplic') ?? readTag(xml, 'pAliq')),
    issAmount: formatMoney(readTag(values, 'vISSQN')),
    issWithheld: readTag(xml, 'tpRetISSQN') === '2',
    netAmount: formatMoney(readTag(values, 'vLiq')),
    approxTaxes: formatApproxTaxes(
      readTag(xml, 'pTotTribSN'),
      readTag(xml, 'vServ'),
    ),
    ibsCbs: toDanfseIbsCbs(xml),
    qrDataUri: accessKey ? await buildQr(accessKey, options) : null,
  }
}

// IBSCBS and valores repeat inside the embedded DPS, and vCBS under
// gTribCompraGov, so every read is scoped to its group.
function toDanfseIbsCbs(xml: string): DanfseIbsCbs | null {
  const nfse = xml.replace(/<DPS\b[\s\S]*/, '')
  const dps = xml.slice(nfse.length)
  const group = readGroup(nfse, 'IBSCBS')
  if (group === null) {
    return null
  }
  const declared = readGroup(dps, 'IBSCBS') ?? ''
  const values = readGroup(group, 'valores') ?? ''
  const state = readGroup(values, 'uf') ?? ''
  const city = readGroup(values, 'mun') ?? ''
  const federal = readGroup(values, 'fed') ?? ''
  const totals = readGroup(group, 'totCIBS') ?? ''
  const ibs = readGroup(totals, 'gIBS') ?? ''
  const cbs = readGroup(totals, 'gCBS') ?? ''
  const ibsAmount = readTag(ibs, 'vIBSTot')
  const cbsAmount = readTag(cbs, 'vCBS')
  return {
    codes: joinFields([
      readTag(declared, 'CST'),
      readTag(declared, 'cClassTrib'),
    ]),
    operationCode: readTag(declared, 'cIndOp') ?? '',
    incidenceCity: joinFields([
      readTag(group, 'cLocalidadeIncid'),
      readTag(group, 'xLocalidadeIncid'),
    ]),
    calculationBase: formatMoney(readTag(values, 'vBC')),
    rateReductions: joinFields(
      [
        readTag(state, 'pRedAliqUF'),
        readTag(city, 'pRedAliqMun'),
        readTag(federal, 'pRedAliqCBS'),
      ].map(formatOptionalRate),
    ),
    ibsRates: joinFields(
      [readTag(state, 'pIBSUF'), readTag(city, 'pIBSMun')].map(
        formatOptionalRate,
      ),
    ),
    cityEffectiveRate: formatRate(readTag(city, 'pAliqEfetMun')),
    cityAmount: formatMoney(readTag(ibs, 'vIBSMun')),
    stateEffectiveRate: formatRate(readTag(state, 'pAliqEfetUF')),
    stateAmount: formatMoney(readTag(ibs, 'vIBSUF')),
    ibsAmount: formatMoney(ibsAmount),
    cbsRate: formatRate(readTag(federal, 'pCBS')),
    cbsEffectiveRate: formatRate(readTag(federal, 'pAliqEfetCBS')),
    cbsAmount: formatMoney(cbsAmount),
    taxesTotal: formatTaxesTotal(ibsAmount, cbsAmount),
    totalWithTaxes: formatMoney(readTag(totals, 'vTotNF')),
  }
}

// The key is printed beside the QR, so a note without it is degraded, not lost.
async function buildQr(
  accessKey: string,
  options: DanfseOptions,
): Promise<string | null> {
  try {
    return await QRCode.toDataURL(accessKey, {
      margin: 0,
      width: 160,
      errorCorrectionLevel: 'M',
    })
  } catch (error) {
    options.report?.(error, 'DANFSe QR code')
    return null
  }
}

function DanfseDocument(data: DanfseData) {
  return (
    <Document title={`NFS-e ${data.number}`}>
      <Page size="A4" style={styles.page}>
        {data.homologation ? (
          <Text style={[styles.watermark, styles.watermarkTop]} fixed>
            NFS-e SEM VALIDADE JURÍDICA
          </Text>
        ) : null}
        {data.cancelled ? (
          <Text style={styles.watermark} fixed>
            CANCELADA
          </Text>
        ) : null}

        <View style={styles.header}>
          <View style={styles.headerIdentity}>
            <Text style={styles.title}>
              DANFSe: Documento Auxiliar da NFS-e
            </Text>
            <Text style={styles.subtitle}>
              Padrão Nacional · Número {data.number} · Série{' '}
              {data.series || EMPTY}
            </Text>
            <Text style={styles.value}>Emitida em {data.issuedAt}</Text>
            <Text style={styles.label}>Chave de acesso</Text>
            <Text style={styles.key}>{formatAccessKey(data.accessKey)}</Text>
            <Text style={styles.consulta}>
              Consulte esta nota em {CONSULTA_URL}; o QR ao lado carrega a chave
              de acesso.
            </Text>
          </View>
          <View style={styles.headerQr}>
            {data.qrDataUri ? (
              <Image src={data.qrDataUri} style={styles.qr} />
            ) : (
              <Text style={styles.label}>QR indisponível</Text>
            )}
          </View>
        </View>

        <View style={styles.block}>
          <Text style={styles.blockTitle}>PRESTADOR DO SERVIÇO</Text>
          <View style={styles.row}>
            <Field label="Nome / Razão social" value={data.issuerName} strong />
            <Field label="CNPJ / CPF" value={data.issuerTaxId} />
            <Field label="Município emissor" value={data.issuerCityCode} />
          </View>
        </View>

        <View style={styles.block}>
          <Text style={styles.blockTitle}>TOMADOR DO SERVIÇO</Text>
          <View style={styles.row}>
            <Field label="Nome / Razão social" value={data.takerName} strong />
            <Field label="CNPJ / CPF" value={data.takerTaxId} />
          </View>
        </View>

        <View style={styles.block}>
          <Text style={styles.blockTitle}>SERVIÇO PRESTADO</Text>
          <View style={styles.row}>
            <Field
              label="Código de tributação nacional"
              value={data.serviceCode}
            />
            <Field label="Município da prestação" value={data.serviceCity} />
            <Field label="Competência" value={data.competence} />
          </View>
          <Text style={styles.label}>Discriminação</Text>
          <Text style={styles.description}>{data.serviceDescription}</Text>
        </View>

        {data.ibsCbs ? <IbsCbsBlock {...data.ibsCbs} /> : null}

        <View style={styles.block}>
          <Text style={styles.blockTitle}>VALORES</Text>
          <View style={styles.row}>
            <Field label="Valor do serviço" value={data.serviceAmount} />
            <Field label="Deduções" value={data.deductionAmount} />
            <Field label="Base de cálculo" value={data.calculationBase} />
            <Field label="Alíquota ISS" value={data.issRate} />
            <Field
              label={data.issWithheld ? 'ISS retido' : 'ISS'}
              value={data.issAmount}
            />
          </View>
          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>VALOR LÍQUIDO DA NOTA</Text>
            <Text style={styles.totalLabel}>{data.netAmount}</Text>
          </View>
          {data.ibsCbs ? (
            <View style={styles.rowSpaced}>
              <Field label="Total do IBS/CBS" value={data.ibsCbs.taxesTotal} />
              <Field
                label="Valor líquido da NFS-e + IBS/CBS"
                value={data.ibsCbs.totalWithTaxes}
                strong
              />
            </View>
          ) : null}
          {data.approxTaxes ? (
            <Text style={styles.approxTaxes}>
              Total aproximado de tributos: {data.approxTaxes} (Lei
              12.741/2012).
            </Text>
          ) : null}
        </View>

        <Text style={styles.footer}>
          Consulte a autenticidade em www.nfse.gov.br com a chave de acesso
          acima. O documento fiscal é o XML; este é a sua representação
          impressa.
        </Text>
      </Page>
    </Document>
  )
}

function IbsCbsBlock(data: DanfseIbsCbs) {
  return (
    <View style={styles.block}>
      <Text style={styles.blockTitle}>TRIBUTAÇÃO IBS / CBS</Text>
      <View style={styles.row}>
        <Field label="CST / cClassTrib" value={data.codes} />
        <Field label="Indicador de operação" value={data.operationCode} />
        <Field label="Município de incidência" value={data.incidenceCity} />
        <Field label="Base de cálculo" value={data.calculationBase} />
      </View>
      <View style={styles.rowSpaced}>
        <Field
          label="Red. alíquota IBS UF / IBS Mun / CBS"
          value={data.rateReductions}
        />
        <Field label="Alíquota IBS UF / IBS Mun" value={data.ibsRates} />
        <Field
          label="Alíq. efetiva municipal IBS"
          value={data.cityEffectiveRate}
        />
        <Field label="Valor apurado municipal IBS" value={data.cityAmount} />
      </View>
      <View style={styles.rowSpaced}>
        <Field
          label="Alíq. efetiva estadual IBS"
          value={data.stateEffectiveRate}
        />
        <Field label="Valor apurado estadual IBS" value={data.stateAmount} />
        <Field label="Valor total apurado IBS" value={data.ibsAmount} />
      </View>
      <View style={styles.rowSpaced}>
        <Field label="Alíquota CBS" value={data.cbsRate} />
        <Field label="Alíquota efetiva CBS" value={data.cbsEffectiveRate} />
        <Field label="Valor total apurado CBS" value={data.cbsAmount} />
      </View>
    </View>
  )
}

function Field(props: { label: string; value: string; strong?: boolean }) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{props.label}</Text>
      <Text style={props.strong ? styles.valueStrong : styles.value}>
        {props.value || EMPTY}
      </Text>
    </View>
  )
}

// The input is a document the Sefin generated over mutual TLS, with a fixed
// schema and a default namespace, so tags are read without a prefix.
function readTag(xml: string, name: string): string | null {
  const match = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)
  const text = match?.[1]?.trim()
  return text ? decodeXml(text) : null
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

// Text in the serialized NFS-e keeps its entities; names like "A &amp; B" are common.
function decodeXml(text: string): string {
  return text.replace(
    /&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi,
    (entity, hex?: string, decimal?: string, name?: string) => {
      if (hex) {
        return String.fromCodePoint(parseInt(hex, 16))
      }
      if (decimal) {
        return String.fromCodePoint(Number(decimal))
      }
      return ENTITIES[name ?? ''] ?? entity
    },
  )
}

// The NFS-e's own valores: vBC also names the IBS/CBS base and the DPS one,
// so both subtrees are cut off first.
function readNfseValues(xml: string): string {
  return readGroup(xml.replace(/<(IBSCBS>|DPS\b)[\s\S]*/, ''), 'valores') ?? ''
}

// Non-greedy: none of the groups read this way nests in itself.
function readGroup(xml: string, name: string): string | null {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)
  return match ? String(match[1]) : null
}

function readAttribute(
  xml: string,
  element: string,
  attribute: string,
): string | null {
  const match = new RegExp(`<${element}\\b[^>]*\\b${attribute}="([^"]*)"`).exec(
    xml,
  )
  return match?.[1] ?? null
}

function numberOf(value: string | null): number | null {
  const number = Number(value ?? '')
  return value && Number.isFinite(number) ? number : null
}

function formatMoney(value: string | null): string {
  const number = numberOf(value)
  if (number === null) {
    return EMPTY
  }
  return number.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

function formatRate(value: string | null): string {
  const number = numberOf(value)
  if (number === null) {
    return EMPTY
  }
  const text = number.toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  })
  return `${text}%`
}

function formatOptionalRate(value: string | null): string | null {
  return value === null ? null : formatRate(value)
}

function joinFields(values: Array<string | null>): string {
  return values.map(value => value ?? EMPTY).join(' / ')
}

// NT 008/2026: the IBS/CBS total is vIBSTot plus vCBS.
function formatTaxesTotal(ibs: string | null, cbs: string | null): string {
  if (ibs === null && cbs === null) {
    return EMPTY
  }
  return formatMoney(String(Number(ibs ?? 0) + Number(cbs ?? 0)))
}

function formatApproxTaxes(
  rate: string | null,
  serviceAmount: string | null,
): string {
  const percent = numberOf(rate)
  if (percent === null) {
    return ''
  }
  const amount = numberOf(serviceAmount)
  if (amount === null) {
    return formatRate(rate)
  }
  return `${formatMoney(String((amount * percent) / 100))} (${formatRate(rate)})`
}

function formatTaxId(value: string | null): string {
  const digits = (value ?? '').replace(/\D/g, '')
  if (digits.length === 14) {
    return digits.replace(
      /^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/,
      '$1.$2.$3/$4-$5',
    )
  }
  if (digits.length === 11) {
    return digits.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4')
  }
  return value || EMPTY
}

// Fifty digits are unreadable in one run; the standard groups them in fours.
function formatAccessKey(value: string): string {
  return value.replace(/(.{4})/g, '$1 ').trim()
}

function formatDateTime(value: string | null): string {
  if (!value) {
    return EMPTY
  }
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) {
    return value
  }
  return parsed.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
}

// A competence is a month: new Date('2026-08-01') read in Sao Paulo is July.
function formatCompetence(value: string | null): string {
  if (!value) {
    return EMPTY
  }
  const [year, month] = value.slice(0, 10).split('-')
  return month && year ? `${month}/${year}` : value
}
