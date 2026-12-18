import { route } from '@/server/api/handler'
import { ok } from '@/server/api/respond'

export const dynamic = 'force-dynamic'

export const GET = route<{ id: string }>(
  'pix-requests:get',
  async ({ tenantId, params, container, sessionId }) =>
    ok(await container.pixRequests.get(tenantId, params.id, sessionId)),
  { allowRequest: true },
)
