// Screen addresses in OpenDeployer for tool results and summaries (R10.12).
//
// Every result about a deployment, Promotion, or Approval_Request carries the
// address of its screen. Addresses are absolute URLs on the Web_App origin,
// `http://127.0.0.1:<port>`, with the port read the same way as the request
// guard (`PORT`, default 3000). The stdio process builds the same addresses
// whether or not the Web_App is running, so the agent can hand them to the
// Local_User.
import { serverPort } from '@/lib/request-guard'
import { AGENT_ACCESS_SETTINGS_PATH } from './access/authorize'

type Env = Record<string, string | undefined>

/** The Web_App origin, such as `http://127.0.0.1:3000`. */
export function webAppOrigin(env: Env = process.env): string {
  return `http://127.0.0.1:${serverPort(env)}`
}

const segment = (value: string): string => encodeURIComponent(value)

/** Screen paths that exist in the Web_App. Ids are URL-encoded. */
export const SCREEN_PATHS = {
  deployment: (id: string) => `/deployments/${segment(id)}`,
  project: (projectId: string) => `/projects/${segment(projectId)}`,
  pipeline: (projectId: string) => `/projects/${segment(projectId)}/pipeline`,
  stories: (projectId: string) => `/projects/${segment(projectId)}/stories`,
  approval: (id: string) => `/approvals/${segment(id)}`,
  approvals: () => '/approvals',
  agentAccessSettings: () => AGENT_ACCESS_SETTINGS_PATH,
} as const

export type Addresses = {
  origin: string
  deployment(id: string): string
  project(projectId: string): string
  /** A Pipeline_Run or Promotion is shown on its project's pipeline screen. */
  pipeline(projectId: string): string
  promotion(projectId: string, promotionId: string): string
  stories(projectId: string): string
  approval(id: string): string
  approvals(): string
  agentAccessSettings(): string
}

/** Address builders for one origin. `origin` must not end with a slash. */
export function createAddresses(origin: string = webAppOrigin()): Addresses {
  const base = origin.replace(/\/+$/, '')
  const at = (path: string) => `${base}${path}`
  return {
    origin: base,
    deployment: (id) => at(SCREEN_PATHS.deployment(id)),
    project: (projectId) => at(SCREEN_PATHS.project(projectId)),
    pipeline: (projectId) => at(SCREEN_PATHS.pipeline(projectId)),
    // Promotions have no screen of their own; the pipeline screen lists them.
    promotion: (projectId) => at(SCREEN_PATHS.pipeline(projectId)),
    stories: (projectId) => at(SCREEN_PATHS.stories(projectId)),
    approval: (id) => at(SCREEN_PATHS.approval(id)),
    approvals: () => at(SCREEN_PATHS.approvals()),
    agentAccessSettings: () => at(SCREEN_PATHS.agentAccessSettings()),
  }
}

/** Addresses on the current Web_App origin, read from the environment on every call. */
export function addresses(): Addresses {
  return createAddresses(webAppOrigin())
}
