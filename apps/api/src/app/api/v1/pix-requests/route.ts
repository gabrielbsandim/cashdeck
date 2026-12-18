import { createPixRequestSchema } from '@cashdeck/application'
import { route } from '@/server/api/handler'
import { ok, readJson } from '@/server/api/respond'

export const dynamic = 'force-dynamic'

export const POST = route(
  'pix-requests:create',
  async ({ request, tenantId, container, session, actor }) => {
    const input = createPixRequestSchema.parse(await readJson(request))
    return ok(
      await container.pixRequests.create(tenantId, input, session, actor),
      201,
    )
  },
  { allowRequest: true },
)
