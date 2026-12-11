import { ValidationError } from '@cashdeck/domain'
import {
  serializeCanonical,
  type XmlNode,
} from '@/invoices/sefin/canonical-xml'
import type { ParsedCertificate } from '@/invoices/sefin/pkcs12'
import { signElement } from '@/invoices/sefin/xml-dsig'

export const NFSE_NAMESPACE = 'http://www.sped.fazenda.gov.br/nfse'
export const DPS_VERSION = '1.02'

export type SefinEnvironment = 'homologation' | 'production'

type DomesticAddress = {
  cityCode: string
  zip: string
  street: string
  number: string
  district: string
  complement?: string | null
}

type ForeignAddress = {
  countryCode: string
  city: string
  state: string
  postalCode: string
  street: string
  number: string
  district: string
  complement?: string | null
}

export type DpsInput = {
  environment: SefinEnvironment
  issuedAt: Date
  competence: Date
  series: string
  number: number
  prestador: {
    cnpj: string
    municipalRegistration?: string | null
    cityCode: string
    // opSimpNac: 1 not opted in, 2 MEI, 3 ME or EPP.
    simplesOption: number
    specialRegime: number
    // Rule E0712 forbids indTotTrib for an ME or EPP; this is pTotTribSN.
    simplesRatePercent?: number | null
  }
  tomador: {
    name: string
    cnpj?: string | null
    cpf?: string | null
    nif?: string | null
    noNifReason?: number | null
    email?: string | null
    address?: DomesticAddress | ForeignAddress | null
  }
  service: {
    cTribNac: string
    nbs?: string | null
    description: string
    placeOfServiceCityCode?: string | null
    placeOfServiceCountryCode?: string | null
  }
  // Where an export's result is used; unlike placeOfServiceCountryCode it
  // leaves the service rendered at the provider's city.
  resultCountryCode?: string | null
  amountCents: number
  // Kept on the record only: rules E0625 and E0631 forbid pAliq unless the
  // tomador withholds the ISS, and withholding is not supported.
  issRatePercent?: number | null
  export?: {
    // BACEN currency code, 220 for USD.
    currencyCode: string
    amountForeignCents: number
    mode: number
    link: number
  } | null
}

export type DpsOptions = { appVersion: string }

export type SignedXml = { id: string; xml: string }

// DPS + IBGE city 7 + registration type 1 (always 2, a CNPJ) + CNPJ 14 + series 5 + number 15.
// The Sefin rejects a DPS whose Id does not rebuild from its own contents.
export function dpsIdFor(input: DpsInput): string {
  const city = digits(input.prestador.cityCode).padStart(7, '0')
  const cnpj = unmasked(input.prestador.cnpj).padStart(14, '0')
  const series = digits(input.series).padStart(5, '0')
  const number = String(Math.trunc(input.number)).padStart(15, '0')
  return `DPS${city}2${cnpj}${series}${number}`
}

export function buildDps(input: DpsInput, options: DpsOptions): XmlNode {
  return {
    name: 'infDPS',
    xmlns: NFSE_NAMESPACE,
    attrs: { Id: dpsIdFor(input) },
    children: [
      { name: 'tpAmb', text: input.environment === 'production' ? '1' : '2' },
      { name: 'dhEmi', text: toBrIsoDateTime(input.issuedAt) },
      { name: 'verAplic', text: options.appVersion },
      { name: 'serie', text: digits(input.series).padStart(5, '0') },
      { name: 'nDPS', text: String(Math.trunc(input.number)) },
      { name: 'dCompet', text: toBrIsoDate(input.competence) },
      { name: 'tpEmit', text: '1' },
      { name: 'finNFSe', text: '0' },
      {
        name: 'cLocEmi',
        text: digits(input.prestador.cityCode).padStart(7, '0'),
      },
      buildPrestador(input.prestador),
      buildTomador(input.tomador),
      // The tomador is always the recipient: Cashdeck has no separate dest group.
      { name: 'indDest', text: '0' },
      buildServico(input),
      buildValores(input),
    ],
  }
}

export async function signDps(
  input: DpsInput,
  cert: ParsedCertificate,
  options: DpsOptions,
): Promise<SignedXml> {
  const infDps = buildDps(input, options)
  const id = dpsIdFor(input)
  const signature = await signElement({
    node: infDps,
    id,
    keyPem: cert.keyPem,
    certPem: cert.certPem,
    algorithm: 'sha256',
  })
  const { xmlns: _inherited, ...inner } = infDps
  const dps: XmlNode = {
    name: 'DPS',
    xmlns: NFSE_NAMESPACE,
    attrs: { versao: DPS_VERSION },
    children: [inner, signature],
  }
  return { id, xml: serializeCanonical(dps) }
}

function buildPrestador(prestador: DpsInput['prestador']): XmlNode {
  const isMeEpp = prestador.simplesOption === 3
  return {
    name: 'prest',
    children: [
      { name: 'CNPJ', text: unmasked(prestador.cnpj) },
      optional('IM', digitsOrNull(prestador.municipalRegistration)),
      {
        name: 'regTrib',
        children: [
          { name: 'opSimpNac', text: String(prestador.simplesOption) },
          isMeEpp ? { name: 'regApTribSN', text: '1' } : null,
          { name: 'regEspTrib', text: String(prestador.specialRegime) },
        ],
      },
    ],
  }
}

function buildTomador(tomador: DpsInput['tomador']): XmlNode {
  return {
    name: 'toma',
    children: [
      tomadorId(tomador),
      { name: 'xNome', text: tomador.name },
      buildAddress(tomador.address),
      optional('email', tomador.email ?? null),
    ],
  }
}

function tomadorId(tomador: DpsInput['tomador']): XmlNode {
  // A CNPJ may carry letters, so only the mask comes off.
  if (tomador.cnpj) return { name: 'CNPJ', text: unmasked(tomador.cnpj) }
  if (tomador.cpf) return { name: 'CPF', text: digits(tomador.cpf) }
  if (tomador.nif) return { name: 'NIF', text: tomador.nif }
  return { name: 'cNaoNIF', text: String(tomador.noNifReason ?? 0) }
}

function buildAddress(
  address: DomesticAddress | ForeignAddress | null | undefined,
): XmlNode | null {
  if (!address) return null
  return {
    name: 'end',
    children: [
      'countryCode' in address ? foreignPart(address) : domesticPart(address),
      { name: 'xLgr', text: address.street },
      { name: 'nro', text: address.number },
      optional('xCpl', address.complement ?? null),
      { name: 'xBairro', text: address.district },
    ],
  }
}

function domesticPart(address: DomesticAddress): XmlNode {
  return {
    name: 'endNac',
    children: [
      { name: 'cMun', text: digits(address.cityCode).padStart(7, '0') },
      { name: 'CEP', text: digits(address.zip) },
    ],
  }
}

function foreignPart(address: ForeignAddress): XmlNode {
  return {
    name: 'endExt',
    children: [
      { name: 'cPais', text: address.countryCode },
      { name: 'cEndPost', text: address.postalCode },
      { name: 'xCidade', text: address.city },
      { name: 'xEstProvReg', text: address.state },
    ],
  }
}

function buildServico(input: DpsInput): XmlNode {
  const { service } = input
  return {
    name: 'serv',
    children: [
      { name: 'locPrest', children: [placeOfService(input)] },
      {
        name: 'cServ',
        children: [
          { name: 'cTribNac', text: digits(service.cTribNac) },
          optional('cNBS', digitsOrNull(service.nbs)),
          { name: 'xDescServ', text: service.description },
        ],
      },
      buildComExt(input.export),
    ],
  }
}

// A remote service is rendered where the provider is established.
function placeOfService(input: DpsInput): XmlNode {
  const { service } = input
  if (service.placeOfServiceCountryCode) {
    return { name: 'cPaisPrestacao', text: service.placeOfServiceCountryCode }
  }
  const city = digits(service.placeOfServiceCityCode ?? '')
  return {
    name: 'cLocPrestacao',
    text: (city || digits(input.prestador.cityCode)).padStart(7, '0'),
  }
}

// The trailing codes are fixed for a plain service export: no foreign trade
// support mechanism, no temporary goods, nothing sent to MDIC.
function buildComExt(exportInfo: DpsInput['export']): XmlNode | null {
  if (!exportInfo) return null
  return {
    name: 'comExt',
    children: [
      { name: 'mdPrestacao', text: String(exportInfo.mode) },
      { name: 'vincPrest', text: String(exportInfo.link) },
      { name: 'tpMoeda', text: exportInfo.currencyCode },
      { name: 'vFatura', text: money(exportInfo.amountForeignCents) },
      { name: 'mecAFComexP', text: '01' },
      { name: 'mecAFComexT', text: '01' },
      { name: 'movTempBens', text: '1' },
      { name: 'mdic', text: '0' },
    ],
  }
}

function buildValores(input: DpsInput): XmlNode {
  return {
    name: 'valores',
    children: [
      {
        name: 'vServPrest',
        children: [{ name: 'vServ', text: money(input.amountCents) }],
      },
      {
        name: 'trib',
        children: [buildTribMun(input), buildTotTrib(input.prestador)],
      },
    ],
  }
}

function buildTribMun(input: DpsInput): XmlNode {
  const resultCountry = exportCountry(input)
  return {
    name: 'tribMun',
    children: [
      { name: 'tribISSQN', text: resultCountry ? '3' : '1' },
      optional('cPaisResult', resultCountry),
      { name: 'tpRetISSQN', text: '1' },
    ],
  }
}

function exportCountry(input: DpsInput): string | null {
  if (!input.export) return null
  if (input.resultCountryCode) return input.resultCountryCode
  const address = input.tomador.address
  if (address && 'countryCode' in address) return address.countryCode
  const country = input.service.placeOfServiceCountryCode
  if (country) return country
  throw new ValidationError(
    'A service export needs the country where its result is used.',
  )
}

// indTotTrib 0 passes the XSD, but rule E0712 rejects it for an ME or EPP:
// the caller has to refuse to emit one without its Simples rate.
function buildTotTrib(prestador: DpsInput['prestador']): XmlNode {
  if (prestador.simplesRatePercent != null) {
    return {
      name: 'totTrib',
      children: [
        { name: 'pTotTribSN', text: prestador.simplesRatePercent.toFixed(2) },
      ],
    }
  }
  return { name: 'totTrib', children: [{ name: 'indTotTrib', text: '0' }] }
}

function money(cents: number): string {
  const rounded = Math.round(cents)
  const sign = rounded < 0 ? '-' : ''
  const absolute = Math.abs(rounded)
  const fraction = String(absolute % 100).padStart(2, '0')
  return `${sign}${Math.floor(absolute / 100)}.${fraction}`
}

function optional(name: string, text: string | null): XmlNode | null {
  return text ? { name, text } : null
}

function unmasked(taxId: string): string {
  return taxId.replace(/[./\-\s]/g, '')
}

function digits(value: string): string {
  return value.replace(/\D/g, '')
}

function digitsOrNull(value: string | null | undefined): string | null {
  return digits(value ?? '') || null
}

const BR_TIME_ZONE = 'America/Sao_Paulo'

export function toBrIsoDateTime(value: Date): string {
  const p = brParts(value)
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}-03:00`
}

export function toBrIsoDate(value: Date): string {
  const p = brParts(value)
  return `${p.year}-${p.month}-${p.day}`
}

function brParts(value: Date): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: BR_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(value)
  const read = (type: string): string =>
    parts.find(part => part.type === type)?.value ?? '00'
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour') === '24' ? '00' : read('hour'),
    minute: read('minute'),
    second: read('second'),
  }
}
