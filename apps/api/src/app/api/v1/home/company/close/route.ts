import { monthlyCloseQuerySchema } from '@cashdeck/application'
import { route, searchParams } from '@/server/api/handler'
import { ok } from '@/server/api/respond'

export const dynamic = 'force-dynamic'

export const GET = route(
  'home:company:close',
  async ({ request, tenantId, container }) => {
    const { month } = monthlyCloseQuerySchema.parse(searchParams(request))
    return ok(await container.monthlyClose(tenantId, month))
  },
)
