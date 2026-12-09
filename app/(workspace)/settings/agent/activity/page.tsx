import type { Metadata } from 'next'
import { AgentActivityFeed } from '@/components/agent-activity-feed'

export const metadata: Metadata = {
  title: 'Agent activity · OpenDeploy',
}

export default function AgentActivityPage() {
  return <AgentActivityFeed />
}
