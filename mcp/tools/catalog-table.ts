// The design's catalog table (design.md, "Tool catalog"), shared by the
// contract tests (Property 25 and the per-tool contract tests, R28.2).
//
// `rdio` is readOnlyHint destructiveHint idempotentHint openWorldHint (T/F).
// `approval` marks the tools whose description says they can start an
// Approval_Request: the `*` rows that `categoryFor` raises to org-prod-write.
import type { ToolCategory } from '../access/levels'
import type { ToolAnnotations, ToolGroup } from '../tool'

export type CatalogRow = { group: ToolGroup; cat: ToolCategory; rdio: string; approval?: true }

export const CATALOG_TABLE: Record<string, CatalogRow> = {
  list_environments: { group: 'environment', cat: 'read', rdio: 'TFTF' },
  list_changes: { group: 'environment', cat: 'read', rdio: 'TFTT' },
  get_tracking_status: { group: 'environment', cat: 'read', rdio: 'TFTF' },
  list_deployments: { group: 'deployment', cat: 'read', rdio: 'TFTF' },
  get_deployment: { group: 'deployment', cat: 'read', rdio: 'TFTF' },
  create_deployment: { group: 'deployment', cat: 'write-local', rdio: 'FFFF' },
  select_changes: { group: 'deployment', cat: 'write-local', rdio: 'FFTT' },
  validate_deployment: { group: 'deployment', cat: 'org-nonprod-write', rdio: 'FFFT' },
  deploy: { group: 'deployment', cat: 'org-nonprod-write', rdio: 'FTFT', approval: true },
  cancel_deployment: { group: 'deployment', cat: 'org-nonprod-write', rdio: 'FFTT' },
  compare_deployment: { group: 'deployment', cat: 'write-local', rdio: 'FFFT' },
  get_change_diff: { group: 'deployment', cat: 'read', rdio: 'TFTF' },
  list_projects: { group: 'project', cat: 'read', rdio: 'TFTF' },
  create_project: { group: 'project', cat: 'write-local', rdio: 'FFFF' },
  register_project: { group: 'project', cat: 'write-local', rdio: 'FFFF' },
  retrieve_to_project: { group: 'project', cat: 'write-local', rdio: 'FTFT' },
  list_local_changes: { group: 'project', cat: 'read', rdio: 'TFTF' },
  read_project_file: { group: 'project', cat: 'read', rdio: 'TFTF' },
  get_repository_status: { group: 'git', cat: 'read', rdio: 'TFTF' },
  list_branches: { group: 'git', cat: 'read', rdio: 'TFTF' },
  get_file_diff: { group: 'git', cat: 'read', rdio: 'TFTF' },
  commit_files: { group: 'git', cat: 'write-local', rdio: 'FTFF' },
  create_branch: { group: 'git', cat: 'write-local', rdio: 'FFFF' },
  switch_branch: { group: 'git', cat: 'write-local', rdio: 'FFTF' },
  fetch_remote: { group: 'git', cat: 'write-local', rdio: 'FFTT' },
  pull_branch: { group: 'git', cat: 'write-local', rdio: 'FTTT' },
  push_branch: { group: 'git', cat: 'write-remote', rdio: 'FTTT' },
  list_user_stories: { group: 'story', cat: 'read', rdio: 'TFTF' },
  get_user_story: { group: 'story', cat: 'read', rdio: 'TFTF' },
  create_user_story: { group: 'story', cat: 'write-local', rdio: 'FFFF' },
  commit_to_user_story: { group: 'story', cat: 'write-local', rdio: 'FTFT' },
  list_pipelines: { group: 'pipeline', cat: 'read', rdio: 'TFTF' },
  get_pipeline: { group: 'pipeline', cat: 'read', rdio: 'TFTF' },
  list_missing_stories: { group: 'pipeline', cat: 'read', rdio: 'TFTF' },
  promote_user_stories: { group: 'pipeline', cat: 'org-nonprod-write', rdio: 'FTFT', approval: true },
  // A Back_Promotion never targets the Production_Stage, so it never starts an Approval_Request.
  back_promote_user_stories: { group: 'pipeline', cat: 'org-nonprod-write', rdio: 'FTFT' },
  retry_promotion: { group: 'pipeline', cat: 'org-nonprod-write', rdio: 'FTFT', approval: true },
  get_promotion: { group: 'pipeline', cat: 'read', rdio: 'TFTF' },
  get_approval_request: { group: 'approval', cat: 'read', rdio: 'TFTF' },
  list_approval_requests: { group: 'approval', cat: 'read', rdio: 'TFTF' },
  cancel_approval_request: { group: 'approval', cat: 'write-local', rdio: 'FFTF' },
  get_settings: { group: 'approval', cat: 'read', rdio: 'TFTF' },
  get_agent_access: { group: 'meta', cat: 'meta', rdio: 'TFTF' },
  get_workflow_guide: { group: 'meta', cat: 'meta', rdio: 'TFTF' },
  get_job: { group: 'job', cat: 'read', rdio: 'TFTF' },
  wait_for_job: { group: 'job', cat: 'read', rdio: 'TFTF' },
  cancel_job: { group: 'job', cat: 'org-nonprod-write', rdio: 'FFTT' },
  // Scratch org tools (org-lifecycle-management design, "MCP tools"); never an Approval_Request.
  get_dev_hub: { group: 'org', cat: 'read', rdio: 'TFTT' },
  list_scratch_orgs: { group: 'org', cat: 'read', rdio: 'TFTT' },
  create_scratch_org: { group: 'org', cat: 'scratch-org-write', rdio: 'FFFT' },
  delete_scratch_org: { group: 'org', cat: 'scratch-org-write', rdio: 'FTTT' },
  push_to_scratch_org: { group: 'org', cat: 'scratch-org-write', rdio: 'FFFT' },
  start_apex_tests: { group: 'org', cat: 'scratch-org-write', rdio: 'FFFT' },
  get_org_operation: { group: 'org', cat: 'read', rdio: 'TFTF' },
  // Data migration tools (bulk-data-migration design, "Agent tools"); never an Approval_Request.
  list_migration_plans: { group: 'data', cat: 'read', rdio: 'TFTF' },
  get_migration_plan: { group: 'data', cat: 'read', rdio: 'TFTF' },
  start_migration_dry_run: { group: 'data', cat: 'read', rdio: 'TFFT' },
  start_migration_run: { group: 'data', cat: 'data-nonprod-write', rdio: 'FFFT' },
  get_migration_run: { group: 'data', cat: 'read', rdio: 'TFTF' },
  start_data_comparison: { group: 'data', cat: 'read', rdio: 'TFFT' },
  get_data_comparison: { group: 'data', cat: 'read', rdio: 'TFTF' },
}

/** The four Tool_Annotations a table row encodes. */
export function annotationsOf(row: CatalogRow): ToolAnnotations {
  const [r, d, i, o] = row.rdio.split('').map((c) => c === 'T')
  return { readOnlyHint: r, destructiveHint: d, idempotentHint: i, openWorldHint: o }
}
