import { ProviderHttpError } from '@/http/transport'

export type Sleep = (ms: number) => Promise<void>

// Short enough for a sync the user waits on: the app gives up after 30 s.
const DELAYS_MS = [1_000, 4_000]
const TRANSIENT_STATUS = new Set([429, 502, 503, 504])
const DROPPED = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
])

const realSleep: Sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export const isTransientStatus = (status: number) =>
  TRANSIENT_STATUS.has(status)

export function isTransientFailure(error: unknown): boolean {
  if (error instanceof ProviderHttpError) {
    return isTransientStatus(error.status)
  }
  return DROPPED.has((error as NodeJS.ErrnoException | null)?.code ?? '')
}

// Reads only: a payment or an invoice whose answer was lost may have gone
// through, so sending it again could do it twice.
export async function retryRead<T>(
  read: () => Promise<T>,
  options: {
    isTransient?: (error: unknown) => boolean
    sleep?: Sleep
    delaysMs?: readonly number[]
  } = {},
): Promise<T> {
  const { isTransient = isTransientFailure, sleep = realSleep } = options
  const [delay, ...later] = options.delaysMs ?? DELAYS_MS
  try {
    return await read()
  } catch (error) {
    if (delay === undefined || !isTransient(error)) throw error
    await sleep(delay)
  }
  return retryRead(read, { ...options, delaysMs: later })
}
