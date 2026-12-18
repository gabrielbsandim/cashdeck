import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

type VercelConfig = { crons: Array<{ path: string; schedule: string }> }

const config = JSON.parse(
  readFileSync(new URL('../../../../vercel.json', import.meta.url), 'utf8'),
) as VercelConfig

const scheduleOf = (path: string) =>
  config.crons.find(cron => cron.path === path)?.schedule

describe('cron schedule', () => {
  // Pluggy collects MeuPluggy items once a day, the C6 one around 14:01 UTC.
  it('runs the open finance backstop daily, after the provider collects', () => {
    const [minute, hour, ...daily] = (
      scheduleOf('/api/cron/open-finance-sync') ?? ''
    ).split(' ')
    expect(daily).toEqual(['*', '*', '*'])
    expect(Number(hour) * 60 + Number(minute)).toBeGreaterThan(14 * 60 + 30)
  })

  // Each preview run asks the feed to collect again, and every bank refresh
  // counts against the Open Finance quota, so it stays a few times a day.
  it('reads the preview feed every few hours while the user is awake', () => {
    const [minute, hours, ...daily] = (
      scheduleOf('/api/cron/preview-sync') ?? ''
    ).split(' ')
    expect(minute).toBe('0')
    expect(daily).toEqual(['*', '*', '*'])
    const [range, step] = (hours ?? '').split('/')
    expect(range).toBe('11-23')
    expect(Number(step)).toBeGreaterThanOrEqual(3)
  })

  // The recap closes the month only after the daily sync brought its last day.
  it('sends the monthly recap on day 1, after the open finance backstop', () => {
    const [minute, hour, day, ...rest] = (
      scheduleOf('/api/cron/monthly-recap') ?? ''
    ).split(' ')
    const [syncMinute, syncHour] = (
      scheduleOf('/api/cron/open-finance-sync') ?? ''
    ).split(' ')
    expect(day).toBe('1')
    expect(rest).toEqual(['*', '*'])
    expect(Number(hour) * 60 + Number(minute)).toBeGreaterThan(
      Number(syncHour) * 60 + Number(syncMinute),
    )
  })

  // The FIPE table publishes the month's prices in its first business days.
  it('refreshes vehicle prices once a month, after the table is out', () => {
    const [, , day, ...rest] = (
      scheduleOf('/api/cron/vehicle-prices') ?? ''
    ).split(' ')
    expect(Number(day)).toBeGreaterThanOrEqual(5)
    expect(rest).toEqual(['*', '*'])
  })

  // The tax reserve alert reads the month's notes, so the import lands first.
  // The second run covers an ADN outage that outlasts the first one's retries.
  it('imports the ADN notes twice a day, first before the alerts run', () => {
    const [minute, hours, ...daily] = (
      scheduleOf('/api/cron/nfse-import') ?? ''
    ).split(' ')
    const [hour, second] = (hours ?? '').split(',')
    expect(Number(second) - Number(hour)).toBeGreaterThanOrEqual(3)
    const [alertsMinute, alertsHour] = (
      scheduleOf('/api/cron/alerts') ?? ''
    ).split(' ')
    expect(daily).toEqual(['*', '*', '*'])
    expect(Number(hour) * 60 + Number(minute)).toBeLessThan(
      Number(alertsHour) * 60 + Number(alertsMinute),
    )
  })
})
