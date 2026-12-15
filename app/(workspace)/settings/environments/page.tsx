import type { Metadata } from 'next'
import { EnvironmentSettingsScreen } from '@/components/environment-settings-screen'

export const metadata: Metadata = {
  title: 'Environment settings · OpenDeployer',
}

export default function EnvironmentSettingsPage() {
  return <EnvironmentSettingsScreen />
}
