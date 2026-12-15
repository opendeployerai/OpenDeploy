import type { Metadata } from 'next'
import { OrgsScreen } from '@/components/orgs-screen'

export const metadata: Metadata = {
  title: 'Orgs · OpenDeployer',
}

export default function OrgsPage() {
  return <OrgsScreen />
}
