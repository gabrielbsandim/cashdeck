import { afterEach, describe, expect, it, vi } from 'vitest'
import { isTransientFailure, retryRead } from '@/http/retry-read'
import { ProviderHttpError } from '@/http/transport'

const dropped = () => Object.assign(new Error('reset'), { code: 'ECONNRESET' })
const answered = (status: number) => new ProviderHttpError('Bank', status, 'x')

function recordingSleep() {
  const waits: number[] = []
  return {
    waits,
    sleep: async (ms: number) => {
      waits.push(ms)
    },
  }
}

describe('isTransientFailure', () => {
  it.each([429, 502, 503, 504])('takes %i as transient', status => {
    expect(isTransientFailure(answered(status))).toBe(true)
  })

  it.each([400, 401, 403, 404, 500])('takes %i as final', status => {
    expect(isTransientFailure(answered(status))).toBe(false)
  })

  it('takes a dropped connection as transient and anything else as final', () => {
    expect(isTransientFailure(dropped())).toBe(true)
    expect(isTransientFailure(new Error('timed out after 20000 ms'))).toBe(
      false,
    )
    expect(isTransientFailure(null)).toBe(false)
  })
})

describe('retryRead', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reads again after growing waits until it answers', async () => {
    const { waits, sleep } = recordingSleep()
    const read = vi
      .fn()
      .mockRejectedValueOnce(answered(503))
      .mockRejectedValueOnce(dropped())
      .mockResolvedValue('ok')
    expect(await retryRead(read, { sleep })).toBe('ok')
    expect(waits).toEqual([1_000, 4_000])
  })

  it('surfaces the last failure after two more reads', async () => {
    const { waits, sleep } = recordingSleep()
    const last = answered(504)
    const read = vi
      .fn()
      .mockRejectedValueOnce(answered(503))
      .mockRejectedValueOnce(answered(503))
      .mockRejectedValue(last)
    await expect(retryRead(read, { sleep })).rejects.toBe(last)
    expect(read).toHaveBeenCalledTimes(3)
    expect(waits).toEqual([1_000, 4_000])
  })

  it('follows the waits it is given', async () => {
    const { waits, sleep } = recordingSleep()
    const read = vi.fn().mockRejectedValue(dropped())
    await expect(
      retryRead(read, { sleep, delaysMs: [5, 6, 7] }),
    ).rejects.toThrow('reset')
    expect(read).toHaveBeenCalledTimes(4)
    expect(waits).toEqual([5, 6, 7])
  })

  it('does not read again after a final failure', async () => {
    const { waits, sleep } = recordingSleep()
    const read = vi.fn().mockRejectedValue(answered(403))
    await expect(retryRead(read, { sleep })).rejects.toThrow('403')
    expect(read).toHaveBeenCalledTimes(1)
    expect(waits).toEqual([])
  })

  it('waits on the real clock by default', async () => {
    vi.useFakeTimers()
    const read = vi
      .fn()
      .mockRejectedValueOnce(dropped())
      .mockResolvedValue('ok')
    const result = retryRead(read)
    await vi.advanceTimersByTimeAsync(999)
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toBe('ok')
  })
})
