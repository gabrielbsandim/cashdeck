import { describe, expect, it } from 'vitest'
import { monthlyCloseQuerySchema } from '@/dtos/monthly-close'

describe('monthlyCloseQuerySchema', () => {
  it('accepts a calendar month and no month at all', () => {
    expect(monthlyCloseQuerySchema.parse({ month: '2026-12' })).toEqual({
      month: '2026-12',
    })
    expect(monthlyCloseQuerySchema.parse({})).toEqual({})
  })

  it('rejects a month outside 01 to 12', () => {
    for (const month of ['2026-00', '2026-13']) {
      expect(monthlyCloseQuerySchema.safeParse({ month }).success).toBe(false)
    }
  })
})
