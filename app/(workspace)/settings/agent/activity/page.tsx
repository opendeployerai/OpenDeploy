import type { Metadata } from 'next'
import { AgentActivityFeed } from '@/components/agent-activity-feed'

export const metadata: Metadata = {
  title: 'Agent activity · OpenDeployer',
}

export default function AgentActivityPage() {
  return <AgentActivityFeed />
}
