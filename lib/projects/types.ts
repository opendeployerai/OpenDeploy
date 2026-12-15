// Domain types for Local_Projects, Retrieve_Snapshots, and the Deployment_Source
// union. Pure types: no Node, SQL, or UI imports, so storage, services, routes,
// and the later MCP layer can all share them.

import type { OrgSourceMode } from '../storage/types'

/** A Salesforce DX project folder on the Local_User's disk, registered with OpenDeployer. */
export type LocalProject = {
  /** UUID assigned by storage. */
  id: string
  /** Isolates sample projects from CLI projects (R16.6). */
  mode: OrgSourceMode
  /** 1 to 40 characters, unique per mode (R1.4). */
  label: string
  /** Absolute, normalized, realpath-resolved Project_Root (R2.1). */
  root: string
  /** Default Package_Directory, relative to the root, from sfdx-project.json. */
  defaultPackageDir: string
  /** Per-project Version_Control flag, off by default (R7.1). Behaviour is Part 2a. */
  versionControl: boolean
  createdAt: string
}

/** Fields the caller supplies; storage assigns id, `versionControl: false`, and `createdAt`. */
export type NewLocalProject = Pick<LocalProject, 'mode' | 'label' | 'root' | 'defaultPackageDir'>

/** sha256 of one file. `path` is relative to the Project_Root with `/` separators. */
export type FileHash = { path: string; sha256: string }

/** Every file in every Package_Directory, sorted by path. */
export type SnapshotContent = { files: FileHash[] }

/** The baseline recorded after a successful Project_Retrieve (R3.4). One per project. */
export type RetrieveSnapshot = {
  projectId: string
  /** The Environment retrieved from, or null when it is no longer known. */
  sourceEnvId: string | null
  sourceLabel: string
  /** `Type:FullName` ids of the components retrieved. */
  componentIds: string[]
  /** Every file in every Package_Directory, sorted by path. */
  files: FileHash[]
  finishedAt: string
}

/**
 * Where a deployment's files come from, stored on each Deployment (R6.1, R12.5).
 * Org-to-org rows use `{ kind: 'org' }`; their `sourceEnvId` is on the row.
 */
export type DeploymentSource =
  | { kind: 'org' }
  | { kind: 'project'; projectId: string; projectLabel: string }
  /** A promotion deploys files checked out in the Promotion_Worktree at the promotion branch tip. */
  | {
      kind: 'promotion'
      projectId: string
      projectLabel: string
      promotionId: string
      worktree: string
    }

export type DeploymentSourceKind = DeploymentSource['kind']
