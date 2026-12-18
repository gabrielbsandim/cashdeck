import { gzipSync } from 'node:zlib'
import { TaxId, ValidationError, type TaxRegime } from '@cashdeck/domain'
import type { InvoiceDraft, IssuerFiscalProfile } from '@cashdeck/application'
import { bacenCurrency } from '@/invoices/bacen-currency'
import {
  toBrIsoDate,
  type DpsInput,
  type SefinEnvironment,
} from '@/invoices/sefin/dps-xml'

export type SefinTarget = 'production' | 'restricted'

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>'
// Brazil has had no daylight saving time since 2019.
const BR_OFFSET = '-03:00'
// The Sefin rejects a dhEmi later than its own clock (E0008).
const CLOCK_MARGIN_MS = 60_000

const SIMPLES_OPTION: Record<TaxRegime, number> = {
  SIMPLES_NACIONAL: 3,
  MEI: 2,
  LUCRO_PRESUMIDO: 1,
  LUCRO_REAL: 1,
}

// A remote service sold abroad: cross-border mode, no link with the tomador.
const EXPORT_MODE = 1
const EXPORT_LINK = 0
// cNaoNIF 2: the client country does not require a NIF.
const NIF_NOT_REQUIRED = 2

export function dpsInputFrom(
  draft: InvoiceDraft,
  at: { environment: SefinTarget; issuedAt: Date },
): DpsInput {
  const fiscal = draft.fiscal
  if (!fiscal)
    throw new ValidationError('A DPS needs the issuer fiscal profile.')
  const tomador = tomadorFrom(draft)
  const dps = draft.dps
  if (!dps) throw new ValidationError('A DPS needs its reserved number.')
  return {
    environment: layoutEnvironment(at.environment),
    issuedAt: at.issuedAt,
    competence: competenceDate(draft.competence, at.issuedAt),
    series: dps.series,
    number: dps.number,
    prestador: prestadorFrom(fiscal),
    tomador,
    service: {
      cTribNac: fiscal.cTribNac,
      nbs: fiscal.nbs,
      description: draft.description,
    },
    resultCountryCode: draft.export ? exportCountry(draft) : null,
    amountCents: brlCents(draft),
    issRatePercent: draft.issRatePercent ?? null,
    export: draft.export ? exportBlock(draft) : null,
  }
}

export function layoutEnvironment(target: SefinTarget): SefinEnvironment {
  return target === 'production' ? 'production' : 'homologation'
}

export function sefinIssuedAt(now: Date): Date {
  const midnight = new Date(`${toBrIsoDate(now)}T00:00:00${BR_OFFSET}`)
  return new Date(Math.max(now.getTime() - CLOCK_MARGIN_MS, midnight.getTime()))
}

export function sefinPayload(signedXml: string): { dpsXmlGZipB64: string } {
  const gzipped = gzipSync(Buffer.from(XML_DECLARATION + signedXml, 'utf8'))
  return { dpsXmlGZipB64: gzipped.toString('base64') }
}

// A plain new Date('2026-11') is UTC midnight, the last day of October in Brazil.
function competenceDate(competence: string, issuedAt: Date): Date {
  if (!/^\d{4}-\d{2}$/.test(competence)) {
    throw new ValidationError('The competence must be a year and month.')
  }
  if (competence > toBrIsoDate(issuedAt).slice(0, 7)) {
    throw new ValidationError('The competence cannot be after the issue date.')
  }
  return new Date(`${competence}-01T00:00:00${BR_OFFSET}`)
}

function prestadorFrom(fiscal: IssuerFiscalProfile): DpsInput['prestador'] {
  return {
    cnpj: fiscal.cnpj,
    municipalRegistration: fiscal.municipalRegistration,
    cityCode: fiscal.cityCode,
    simplesOption: SIMPLES_OPTION[fiscal.taxRegime],
    specialRegime: 0,
    simplesRatePercent: fiscal.simplesRatePercent,
  }
}

// cNaoNIF stands in for a missing id only together with the client address.
function tomadorFrom(draft: InvoiceDraft): DpsInput['tomador'] {
  const name = draft.clientName
  if (!draft.export) return { name, ...domesticId(draft) }
  const taxId = draft.clientTaxId?.trim()
  const address = draft.clientAddress
  if (!taxId && !address) {
    throw new ValidationError(
      'An export to a client without a tax id needs the client address.',
    )
  }
  const id = taxId ? { nif: taxId } : { noNifReason: NIF_NOT_REQUIRED }
  if (!address) return { name, ...id }
  return {
    name,
    ...id,
    address: { countryCode: exportCountry(draft), ...address },
  }
}

// TaxId.parse checks the digits, so a typo never spends a DPS number at the Sefin.
function domesticId(
  draft: InvoiceDraft,
): Pick<DpsInput['tomador'], 'cnpj' | 'cpf'> {
  const taxId = draft.clientTaxId?.trim()
  if (!taxId) throw new ValidationError('A DPS needs the client tax id.')
  const parsed = TaxId.parse(taxId)
  return parsed.kind === 'CPF' ? { cpf: parsed.value } : { cnpj: parsed.value }
}

function exportCountry(draft: InvoiceDraft): string {
  const country = draft.clientCountry.trim().toUpperCase()
  if (country === 'BR') {
    throw new ValidationError('An export needs a client outside Brazil.')
  }
  return country
}

function brlCents(draft: InvoiceDraft): number {
  if (draft.currency === 'BRL') return draft.amountCents
  if (draft.brlAmountCents == null) {
    throw new ValidationError('A foreign currency invoice needs its BRL total.')
  }
  return draft.brlAmountCents
}

function exportBlock(draft: InvoiceDraft): NonNullable<DpsInput['export']> {
  const currencyCode = bacenCurrency(draft.currency)
  if (!currencyCode) {
    throw new ValidationError(
      `Currency ${draft.currency} cannot be exported yet.`,
    )
  }
  return {
    currencyCode,
    amountForeignCents: draft.amountCents,
    mode: EXPORT_MODE,
    link: EXPORT_LINK,
  }
}
