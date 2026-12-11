import type { ReactNode } from 'react'
import { SettingsTabs } from '@/components/settings-tabs'

/** The Settings section: Environments and Agent access, switched with tabs. */
export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <SettingsTabs />
      {children}
    </>
  )
}
