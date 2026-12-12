import {
  createInvoiceDraftSchema,
  listInvoicesQuerySchema,
} from '@cashdeck/application'
import { route, searchParams } from '@/server/api/handler'
import { ok, okPage, readJson } from '@/server/api/respond'

export const dynamic = 'force-dynamic'

export const GET = route(
  'invoices:list',
  async ({ request, tenantId, container }) => {
    const query = listInvoicesQuerySchema.parse(searchParams(request))
    const page = await container.listInvoices(tenantId, query)
    return okPage(page.items, page.nextCursor)
  },
)

export const POST = route(
  'invoices:create',
  async ({ request, tenantId, container }) => {
    const input = createInvoiceDraftSchema.parse(await readJson(request))
    return ok(await container.invoiceDrafts.create(tenantId, input), 201)
  },
)
