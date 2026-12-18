import { z } from 'zod'
import {
  isoDate,
  isoMonth,
  moneyViewSchema,
  pageQuerySchema,
  uploadSchema,
} from '@/dtos/common'
import { INVOICE_STATUSES, TEMPLATE_BILLING } from '@/ports/records'

export const ISSUER_KINDS = ['NATIONAL', 'MUNICIPAL'] as const
export const CERTIFICATE_STATES = ['VALID', 'EXPIRING_SOON', 'EXPIRED'] as const

export const serviceCodeSchema = z.object({
  code: z.string(),
  description: z.string(),
})

export const issuerSetupViewSchema = z.object({
  kind: z.enum(ISSUER_KINDS),
  city: z.string(),
  certificateName: z.string().nullable(),
  certificateExpiresOn: isoDate.nullable(),
  certificateState: z.enum(CERTIFICATE_STATES).nullable(),
  municipalRegistration: z.string(),
  serviceCode: serviceCodeSchema,
  cityCode: z.string().nullable(),
  cTribNac: z.string().nullable(),
  nbs: z.string().nullable(),
})

export type IssuerSetupView = z.infer<typeof issuerSetupViewSchema>

export const saveIssuerSchema = z.object({
  kind: z.enum(ISSUER_KINDS),
  city: z.string().trim().min(1).max(80),
  municipalRegistration: z.string().trim().min(1).max(40),
  serviceCode: z.string().trim().min(1).max(10),
  // Optional so an app build without these fields still saves its setup.
  cityCode: z
    .string()
    .trim()
    .regex(/^\d{7}$/, 'Expected the 7 digit IBGE city code')
    .optional(),
  cTribNac: z
    .string()
    .trim()
    .transform(value => value.replaceAll('.', ''))
    .pipe(z.string().regex(/^\d{6}$/, 'Expected the 6 digit cTribNac'))
    .optional(),
  nbs: z
    .string()
    .trim()
    .transform(value => value.replaceAll('.', ''))
    .pipe(z.string().regex(/^\d{9}$/, 'Expected the 9 digit NBS code'))
    .optional(),
})

export const issuerCertificateSchema = uploadSchema.extend({
  password: z.string().min(1).max(200),
  expiresOn: isoDate,
})

export const issuerTestViewSchema = z.object({
  protocol: z.string(),
  elapsedMs: z.int(),
})

export const invoiceViewSchema = z.object({
  id: z.string(),
  client: z.string(),
  amount: moneyViewSchema,
  status: z.enum(INVOICE_STATUSES),
  number: z.string().nullable(),
  competence: isoMonth,
  issueOn: isoDate,
  recurring: z.boolean(),
  isExport: z.boolean(),
  pdfUrl: z.string().nullable(),
})

export type InvoiceView = z.infer<typeof invoiceViewSchema>

export const listInvoicesQuerySchema = pageQuerySchema.extend({
  status: z.enum(INVOICE_STATUSES).optional(),
  month: isoMonth.optional(),
})

// Notaas accepts a cancellation reason of 15 to 255 characters.
export const cancelInvoiceSchema = z.object({
  reason: z.string().trim().min(15).max(255),
})

const addressText = (max: number) => z.string().trim().min(1).max(max)

// Lengths of the national DPS address, which a foreign client without a tax id needs.
export const clientAddressSchema = z.object({
  street: addressText(255),
  number: addressText(60),
  complement: addressText(156).nullable().optional(),
  district: addressText(60),
  city: addressText(60),
  state: addressText(60),
  postalCode: addressText(11),
})

const clientAddressViewSchema = clientAddressSchema.extend({
  complement: z.string().nullable(),
})

export const templateClientSchema = z.object({
  name: z.string().trim().min(1).max(120),
  taxId: z.string().trim().min(1).max(40).nullable().optional(),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/, 'Expected an ISO country code')
    .optional(),
  address: clientAddressSchema.nullable().optional(),
})

const templateFields = {
  client: templateClientSchema,
  description: z.string().trim().min(1).max(500),
  serviceCode: z.string().trim().min(1).max(10),
  amountCents: z.int().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/, 'Expected an ISO currency code'),
  billing: z.enum(TEMPLATE_BILLING),
  hours: z.number().positive().max(744).nullable(),
  dayOfMonth: z.int().min(1).max(31),
  active: z.boolean(),
}

export const createInvoiceTemplateSchema = z.object({
  ...templateFields,
  currency: templateFields.currency.default('BRL'),
  billing: templateFields.billing.default('FIXED'),
  hours: templateFields.hours.default(null),
  active: templateFields.active.default(true),
})

export const updateInvoiceTemplateSchema = z.object(templateFields).partial()

export const updateInvoiceDraftSchema = z
  .object({
    client: templateClientSchema,
    description: templateFields.description,
    serviceCode: templateFields.serviceCode,
    amountCents: templateFields.amountCents,
    currency: templateFields.currency,
    brlAmountCents: z.number().int().positive(),
    issueOn: isoDate,
    competence: isoMonth,
  })
  .partial()
  .refine(input => Object.values(input).some(value => value !== undefined), {
    message: 'Send at least one field to change.',
  })

export const createInvoiceDraftSchema = z.object({
  client: templateClientSchema,
  description: templateFields.description,
  serviceCode: templateFields.serviceCode,
  amountCents: templateFields.amountCents,
  currency: templateFields.currency,
  brlAmountCents: z.number().int().positive().optional(),
  competence: isoMonth,
  issueOn: isoDate,
  // The company income this note bills; it leaves the unbilled list.
  receiptId: z.string().min(1).optional(),
})

export const invoiceDetailViewSchema = invoiceViewSchema.extend({
  clientTaxId: z.string().nullable(),
  clientCountry: z.string(),
  clientAddress: clientAddressViewSchema.nullable(),
  description: z.string(),
  serviceCode: z.string(),
  brlAmountCents: z.number().int().nullable(),
})

export type InvoiceDetailView = z.infer<typeof invoiceDetailViewSchema>

export const invoiceTemplateViewSchema = z.object({
  id: z.string(),
  client: z.object({
    id: z.string(),
    name: z.string(),
    taxId: z.string().nullable(),
    country: z.string(),
    address: clientAddressViewSchema.nullable(),
  }),
  description: z.string(),
  serviceCode: z.string(),
  amount: moneyViewSchema,
  billing: z.enum(TEMPLATE_BILLING),
  hours: z.number().nullable(),
  cycleAmount: moneyViewSchema,
  dayOfMonth: z.int(),
  active: z.boolean(),
})

export type InvoiceTemplateView = z.infer<typeof invoiceTemplateViewSchema>

export const invoiceClientProfileViewSchema = z.object({
  client: z.object({
    name: z.string(),
    taxId: z.string().nullable(),
    country: z.string(),
    address: clientAddressViewSchema.nullable(),
  }),
  description: z.string(),
  serviceCode: z.string(),
  currency: z.string(),
  amountCents: z.int(),
  lastIssueOn: isoDate,
})

export type InvoiceClientProfileView = z.infer<
  typeof invoiceClientProfileViewSchema
>
