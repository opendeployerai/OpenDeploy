import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'

import { dataMigrationErrorResponse } from '@/lib/api/data-migration-errors'
import { jsonError, withApiErrors } from '@/lib/api/errors'
import { getDataMigrationService } from '@/lib/data-migration/service'

export const runtime = 'nodejs'

type RouteContext = {
  params: Promise<{ id: string; stepId: string }>
}

/** An ASCII-only, quote-free file name for the `filename` parameter; the UTF-8 form goes in `filename*`. */
function contentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
}

/**
 * Streams a Run_Step's Error_File as a CSV attachment (R10.2, R10.3). The
 * service resolves the path inside the run's Migration_Workspace; the Host and
 * Origin checks in `proxy.ts` run before this handler (R10.3). The response is
 * never cached because the file holds transformed record values.
 */
export async function GET(_request: Request, { params }: RouteContext) {
  const { id, stepId } = await params
  return withApiErrors(async () => {
    const result = await getDataMigrationService().errorFile(id, stepId)
    if (!result.ok) return dataMigrationErrorResponse(result.error)

    // Open before streaming, so a file removed by the retention sweep since
    // the lookup is a 404 rather than a broken stream.
    let handle
    try {
      handle = await open(result.value.path, 'r')
    } catch {
      return jsonError(404, 'not_found', 'The Error_File is no longer available. Error_Files are kept for 30 days.')
    }
    let size: number
    try {
      size = (await handle.stat()).size
    } catch (error) {
      await handle.close()
      throw error
    }
    const body = Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array>
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Length': String(size),
        'Content-Disposition': contentDisposition(result.value.fileName),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  })
}
