'use client'

import Link from 'next/link'
import { ApprovalsLink } from '@/components/approvals-link'
import { ConnectedOrgsSection } from '@/components/orgs/connected-orgs-section'
import { OperationsSection } from '@/components/orgs/operations-list'
import { SandboxesSection } from '@/components/orgs/sandboxes-section'
import { ScratchOrgsSection } from '@/components/orgs/scratch-orgs-section'
import { SettingsLink } from '@/components/settings-link'

const DASHBOARD_PATH = '/dashboard'

/**
 * The Orgs_Screen: authorize orgs for the Salesforce CLI, pick a Dev Hub, and
 * manage scratch orgs and sandboxes. Each section is its own component under
 * `components/orgs/`; this screen only lays them out.
 */
export function OrgsScreen() {
  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-6 py-6 md:px-10">
          <Link
            href={DASHBOARD_PATH}
            className="w-fit text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            ← All deployments
          </Link>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-col gap-1">
              <h1 className="text-xl font-semibold tracking-tight">Orgs</h1>
              <p className="text-sm text-muted-foreground">
                Connect orgs to the Salesforce CLI, choose a Dev Hub, and manage scratch orgs and sandboxes.
              </p>
            </div>
            <div className="flex items-center gap-3">
              <SettingsLink />
              <ApprovalsLink />
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-10 px-6 py-8 md:px-10">
        <ConnectedOrgsSection />
        <ScratchOrgsSection />
        <SandboxesSection />
        <OperationsSection />
      </main>
    </div>
  )
}
