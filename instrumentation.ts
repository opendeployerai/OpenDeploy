// Runs once per server start. Startup work (config, Data_Directory, migrations,
// staging cleanup, the LeaseKeeper that runs the Job_Monitor) lives in lib/startup.ts. It is imported
// dynamically inside the Node.js guard so node:sqlite, node:fs, and
// child_process never reach the edge bundle. On failure it logs the named
// error and exits the process with code 1.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { registerNodeServer } = await import('./lib/startup')
    // Deployment and promotion changes made by the Web_App re-check pending approvals (R7.12, R7.16).
    const { installApprovalRecheckHook } = await import('./mcp/approvals/recheck-hook')
    installApprovalRecheckHook()
    await registerNodeServer()
  }
}
