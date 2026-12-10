/**
 * Quit confirmation check (R8.6): asks the running Server_Process for its
 * deployments (`GET /api/deployments`, which returns `{ deployments: [{ status }] }`)
 * and reports whether any is `queued` or `running`.
 *
 * Quitting must never be blocked by the check itself: any failure (server not
 * answering, timeout, unexpected body) returns false.
 */
import { needsQuitConfirmation } from '../lib/desktop/quit'

export const QUIT_CHECK_TIMEOUT_MS = 3_000

export type FetchLike = (url: string, init: { signal: AbortSignal; redirect: 'manual' }) => Promise<Response>

export async function deploymentsNeedQuitConfirmation(
  origin: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs: number = QUIT_CHECK_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const response = await fetchImpl(`${origin.replace(/\/+$/, '')}/api/deployments`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    })
    if (!response.ok) return false
    const body: unknown = await response.json()
    const list = (body as { deployments?: unknown } | null)?.deployments
    if (!Array.isArray(list)) return false
    const deployments = list.filter(
      (d): d is { status: string } => typeof (d as { status?: unknown } | null)?.status === 'string',
    )
    return needsQuitConfirmation(deployments)
  } catch {
    return false
  }
}
