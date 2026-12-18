import { z } from 'zod'
import { isoMonth, moneyViewSchema } from '@/dtos/common'

const calendarMonth = isoMonth.refine(value => {
  const month = Number(value.slice(5))
  return month >= 1 && month <= 12
}, 'Expected a calendar month')

export const monthlyCloseQuerySchema = z.object({
  month: calendarMonth.optional(),
})

export type MonthlyCloseQuery = z.infer<typeof monthlyCloseQuerySchema>

export const monthlyCloseViewSchema = z.object({
  competence: isoMonth,
  cash: moneyViewSchema,
  reserve: moneyViewSchema,
  pending: moneyViewSchema,
  revenueMissing: z.boolean(),
  steps: z.tuple([
    z.object({
      order: z.literal(1),
      kind: z.literal('PRO_LABORE'),
      amount: moneyViewSchema,
      recorded: moneyViewSchema,
      left: moneyViewSchema,
    }),
    z.object({
      order: z.literal(2),
      kind: z.literal('PROFIT_DISTRIBUTION'),
      amount: moneyViewSchema.nullable(),
      recorded: moneyViewSchema,
      left: moneyViewSchema.nullable(),
    }),
  ]),
})

export type MonthlyCloseView = z.infer<typeof monthlyCloseViewSchema>
