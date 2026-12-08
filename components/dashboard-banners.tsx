import Link from 'next/link'
import { AlertTriangle, FlaskConical, Settings2 } from 'lucide-react'

import type { DashboardBanner } from '@/lib/dashboard-banners'

type Props = {
  banners: readonly DashboardBanner[]
  /** Where to install the Salesforce CLI. */
  installUrl: string
}

const linkClass = 'font-medium underline underline-offset-4 hover:opacity-80'

/** Notices above the pipeline: missing CLI, sample data, no saved Environments (Req 4.8, 5.6). */
export function DashboardBanners({ banners, installUrl }: Props) {
  if (banners.length === 0) return null
  return (
    <div className="flex flex-col gap-3">
      {banners.map((banner) => {
        switch (banner) {
          case 'cli_not_installed':
            return (
              <div
                key={banner}
                role="alert"
                className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
              >
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                <p>
                  Salesforce CLI is not installed. OpenDeploy needs the <code>sf</code> command to read your orgs.{' '}
                  <a href={installUrl} target="_blank" rel="noopener noreferrer" className={linkClass}>
                    Installation guide
                  </a>
                </p>
              </div>
            )
          case 'sample_data':
            return (
              <div
                key={banner}
                role="status"
                className="flex items-start gap-3 rounded-lg border border-border bg-muted px-4 py-3 text-sm"
              >
                <FlaskConical className="mt-0.5 size-4 shrink-0" aria-hidden />
                <p>
                  Sample data is in use. Environments and changes are built-in examples, and no org is contacted. Git operations
                  run against a local sample repository and a <code>file://</code> remote.
                </p>
              </div>
            )
          case 'sample_git_required':
            return (
              <div
                key={banner}
                role="alert"
                className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
              >
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                <p>Git is required for the version control sample. Install Git and restart OpenDeploy to use it.</p>
              </div>
            )
          case 'no_environments':
            return (
              <div
                key={banner}
                role="status"
                className="flex items-start gap-3 rounded-lg border border-border bg-background px-4 py-3 text-sm"
              >
                <Settings2 className="mt-0.5 size-4 shrink-0" aria-hidden />
                <p>
                  No environments are saved yet.{' '}
                  <Link href="/settings/environments" className={linkClass}>
                    Set up environments
                  </Link>
                </p>
              </div>
            )
        }
      })}
    </div>
  )
}
