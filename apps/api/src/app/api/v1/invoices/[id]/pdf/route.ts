import { route } from '@/server/api/handler'
import { fileResponse } from '@/server/api/respond'

export const dynamic = 'force-dynamic'
// Rendering a Sefin DANFSe may first fetch its XML, which can take up to 30 s.
export const maxDuration = 300

export const GET = route<{ id: string }>(
  'invoices:pdf',
  async ({ tenantId, params, container }) => {
    const file = await container.invoiceLifecycle.file(
      tenantId,
      params.id,
      'PDF',
    )
    return fileResponse(file.bytes, file.mimeType, file.fileName)
  },
)
