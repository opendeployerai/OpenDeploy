import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'

import { dataMigrationErrorResponse } from '@/lib/api/data-migration-errors'
import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * Streams the CSV export of a Data_Comparison as a download (R15.13). The
 * file lives in the comparison's workspace; records are never cached.
 */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id } = await params
  return withApiErrors(async () => {
    const result = await getDataMigrationService().exportComparison(id)
    if (!result.ok) return dataMigrationErrorResponse(result.error)
    const { path, fileName, rows } = result.value

    let size: number
    try {
      size = (await stat(path)).size
    } catch {
      return jsonError(404, 'not_found', 'The comparison export file is no longer available.')
    }

    const body = Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${fileName.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
        'Content-Length': String(size),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Export-Rows': String(rows),
      },
    })
  })
}
