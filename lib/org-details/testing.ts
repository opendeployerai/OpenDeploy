/** Test helper: an OrgDetailService over its own in-memory store, so tests share no Stored_Copies. */

import type { OrgSourceMode } from '../storage'
import { MemoryOrgDetailStore } from '../storage/memory-org-details'
import { createOrgDetailService, type OrgDetailService, type OrgDetailServiceDeps } from './service'

export function memoryOrgDetailService(
  options: { mode?: OrgSourceMode } & Omit<OrgDetailServiceDeps, 'store' | 'mode'> = {},
): OrgDetailService {
  const { mode = 'cli', ...deps } = options
  return createOrgDetailService({ ...deps, store: new MemoryOrgDetailStore().orgDetails, mode: () => mode })
}
