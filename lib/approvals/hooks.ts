// Approval invalidation hook (design "Detecting invalidation on every state
// change", mechanism 2; R7.12, R7.16).
//
// The domain services call `notifyDeploymentChanged(id)` after they store a
// change to a deployment or its promotion. The MCP side registers
// `ApprovalService.recheckForDeployment` here at startup, so `lib/` never
// imports the approval service. With no hook registered the call does nothing.
// A failing hook is logged and swallowed: it never fails the domain operation,
// and the lazy re-check on read still catches the change.

export type ApprovalRecheckHook = (deploymentId: string) => Promise<void>

// Kept on globalThis so every bundle of the process (Next.js route handlers,
// instrumentation, the MCP entry points) shares one registration.
const HOOK_KEY = Symbol.for('opendeploy.approvalRecheckHook')
type HookHolder = { [HOOK_KEY]?: ApprovalRecheckHook | null }
const holder = globalThis as HookHolder

/** Registers the hook, replacing any earlier one. `null` removes it. */
export function setApprovalRecheckHook(hook: ApprovalRecheckHook | null): void {
  holder[HOOK_KEY] = hook
}

/** True when a hook is registered. */
export function hasApprovalRecheckHook(): boolean {
  return typeof holder[HOOK_KEY] === 'function'
}

/**
 * Re-checks the Approval_Requests of a deployment after a stored change.
 * Never throws; a null or empty id does nothing.
 */
export async function notifyDeploymentChanged(deploymentId: string | null | undefined): Promise<void> {
  const hook = holder[HOOK_KEY]
  if (!hook || !deploymentId) return
  try {
    await hook(deploymentId)
  } catch (error) {
    console.warn(`[opendeploy] Could not re-check the approval requests of deployment ${deploymentId}.`, error)
  }
}
