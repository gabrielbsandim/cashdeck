import { BILL_STATUSES } from '@cashdeck/domain'
import { z } from 'zod'
import { entityKindSchema } from '@/dtos/common'
import { pixPreviewViewSchema } from '@/dtos/pix-contacts'
import { CHAT_ACTION_STATUSES } from '@/ports/chat'

// Saved contacts only, so a leaked token never reaches a new Pix key.
export const createPixRequestSchema = z
  .strictObject({
    clientId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
    contactId: z.string().min(1).optional(),
    handle: z.string().trim().min(1).max(32).optional(),
    amountCents: z.int().positive().max(100_000_000),
    entity: entityKindSchema,
    note: z.string().trim().min(1).max(140).optional(),
  })
  .refine(
    input => (input.contactId === undefined) !== (input.handle === undefined),
    { message: 'Give either the contactId or the handle of a saved contact.' },
  )

export type CreatePixRequestInput = z.infer<typeof createPixRequestSchema>

export const pixRequestViewSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  status: z.enum(CHAT_ACTION_STATUSES),
  billStatus: z.enum(BILL_STATUSES).nullable(),
  amountCents: z.int(),
  contact: z.string(),
  recipient: pixPreviewViewSchema.shape.recipient.nullable(),
  error: z.string().nullable(),
  expiresAt: z.string(),
})

export type PixRequestView = z.infer<typeof pixRequestViewSchema>
