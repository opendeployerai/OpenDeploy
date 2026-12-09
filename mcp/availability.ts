// Whether a local-projects-and-version-control service area is wired (R17.5).
//
// Project, Git, story, and pipeline tools are registered unconditionally. The
// pipeline checks `serviceAvailable` for each area in `tool.needs` at call
// time and answers `not_available` when one is missing, before the handler
// runs. `getMcpServices` uses the same answer to leave the area's services
// `null`, and the Workflow_Guide uses it to describe what the agent can do
// (R15.7).
//
// The LPVC modules are all present in this build, so every area is available
// by default. Tests force an area off with `setServiceAvailabilityForTests`.
import { SERVICE_AREAS, type ServiceArea } from './tool'

const DEFAULT_AVAILABILITY: Readonly<Record<ServiceArea, boolean>> = {
  projects: true,
  git: true,
  pipeline: true,
}

let overrides: Partial<Record<ServiceArea, boolean>> = {}

/** True when the area's services are wired and its tools can run. Read on every call. */
export function serviceAvailable(area: ServiceArea): boolean {
  return overrides[area] ?? DEFAULT_AVAILABILITY[area]
}

/** The areas that are currently missing, in SERVICE_AREAS order. */
export function unavailableAreas(): ServiceArea[] {
  return SERVICE_AREAS.filter((area) => !serviceAvailable(area))
}

/** The first area in `needs` that is missing, or null when all are available. */
export function firstUnavailable(needs: readonly ServiceArea[]): ServiceArea | null {
  return needs.find((area) => !serviceAvailable(area)) ?? null
}

/** Test helper: force areas on or off. Areas not named keep their current override. */
export function setServiceAvailabilityForTests(next: Partial<Record<ServiceArea, boolean>>): void {
  overrides = { ...overrides, ...next }
}

/** Test helper: drop every override. */
export function resetServiceAvailabilityForTests(): void {
  overrides = {}
}
