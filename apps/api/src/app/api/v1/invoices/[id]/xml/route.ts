import { route } from '@/server/api/handler'
import { fileResponse } from '@/server/api/respond'

export const dynamic = 'force-dynamic'
// Fetching the document from the Sefin on demand can take up to 30 s.
export const maxDuration = 300

export const GET = route<{ id: string }>(
  'invoices:xml',
  async ({ tenantId, params, container }) => {
    const file = await container.invoiceLifecycle.file(
      tenantId,
      params.id,
      'XML',
    )
    return fileResponse(file.bytes, file.mimeType, file.fileName)
  },
)
