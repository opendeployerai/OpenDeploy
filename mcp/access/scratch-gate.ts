// The Agent scratch org gate (org-lifecycle-management R13.3 to R13.7).
//
// `scratchToolGate` is pure. `authorize` calls it for every call that names
// the Designated_Dev_Hub or a scratch org, and for every `scratch-org-write`
// tool; the Deployment_Assistant calls it with the same facts. The rules run
// in this order and a refusal returns the first one that fails:
//
// 1. Agent_Access is on (R6.2): `agent_access_off`.
// 2. The Designated_Dev_Hub is saved as an Environment (R13.3): `devhub_not_saved`.
// 3. Levels (R13.4, R13.5, R13.7): a read tool needs `read-only` on the Dev
//    Hub Environment; a write tool needs `non-production` on the lowest of
//    the Dev Hub Environment, the Local_Project, and the scratch org's
//    Environment, each when it applies: `permission_denied`.
// 4. A write tool that names a scratch org (delete, push, tests) acts only on
//    a Managed_Scratch_Org (R13.6): `not_managed_scratch_org`.
//
// An allowed call always goes `direct`: no scratch org tool creates an
// Approval_Request (R13.5).
import { type AgentAccessLevel, lowest, rank } from './levels'

/** Address of the Agent access screen, named in `agent_access_off`. Same value as authorize's. */
const SETTINGS_PATH = '/settings/agent'

/** One Environment or Local_Project with its current Agent_Access_Level. */
export type ScratchLevelFact = { id: string; label: string; level: AgentAccessLevel }

export type ScratchGateInput = {
  settings: { enabled: boolean }
  /** `read` for get_dev_hub, list_scratch_orgs, get_org_operation; `scratch-org-write` for the rest. */
  category: 'read' | 'scratch-org-write'
  /** The Designated_Dev_Hub's Environment; null when no Dev Hub is designated or it is not saved. */
  devHub: ScratchLevelFact | null
  /** Local_Projects the call uses: the push source, or `pushProject` on creation. */
  projects?: readonly ScratchLevelFact[]
  /** The scratch org the call names (delete, push, tests). Absent for creation and reads. */
  scratchOrg?: { org: string; managed: boolean; environment: ScratchLevelFact | null }
  settingsAddress?: string
}

export type ScratchDenial =
  | { code: 'not_enabled'; errorCode: 'agent_access_off'; settingsAddress: string }
  | { code: 'devhub_not_saved'; errorCode: 'devhub_not_saved' }
  | {
      code: 'access_denied'
      errorCode: 'permission_denied'
      scope: 'environment' | 'project'
      label: string
      level: AgentAccessLevel
      needs: AgentAccessLevel
    }
  | { code: 'not_managed_scratch_org'; errorCode: 'not_managed_scratch_org'; org: string }

export type ScratchGateDecision =
  | { allow: true; effective: AgentAccessLevel; route: 'direct' }
  | { allow: false; denial: ScratchDenial }

export function scratchToolGate(input: ScratchGateInput): ScratchGateDecision {
  if (!input.settings.enabled) {
    return deny({ code: 'not_enabled', errorCode: 'agent_access_off', settingsAddress: input.settingsAddress ?? SETTINGS_PATH })
  }
  const devHub = input.devHub
  if (!devHub) return deny({ code: 'devhub_not_saved', errorCode: 'devhub_not_saved' })

  // The levels that apply, Dev Hub first so a tie names the Dev Hub.
  const applicable: { scope: 'environment' | 'project'; fact: ScratchLevelFact }[] = [{ scope: 'environment', fact: devHub }]
  if (input.category === 'scratch-org-write') {
    for (const project of input.projects ?? []) applicable.push({ scope: 'project', fact: project })
    const env = input.scratchOrg?.environment
    if (env) applicable.push({ scope: 'environment', fact: env })
  }
  const needs: AgentAccessLevel = input.category === 'read' ? 'read-only' : 'non-production'
  const effective = lowest(applicable.map((a) => a.fact.level))
  if (rank(effective) < rank(needs)) {
    const denying = applicable.find((a) => a.fact.level === effective) ?? applicable[0]
    return deny({
      code: 'access_denied',
      errorCode: 'permission_denied',
      scope: denying.scope,
      label: denying.fact.label,
      level: effective,
      needs,
    })
  }

  if (input.category === 'scratch-org-write' && input.scratchOrg && !input.scratchOrg.managed) {
    return deny({ code: 'not_managed_scratch_org', errorCode: 'not_managed_scratch_org', org: input.scratchOrg.org })
  }
  return { allow: true, effective, route: 'direct' }
}

function deny(denial: ScratchDenial): ScratchGateDecision {
  return { allow: false, denial }
}
