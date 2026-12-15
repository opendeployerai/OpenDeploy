import type { Metadata } from 'next'
import { AgentAccessScreen } from '@/components/agent-access-screen'

export const metadata: Metadata = {
  title: 'Agent access · OpenDeployer',
}

export default function AgentAccessPage() {
  return <AgentAccessScreen />
}
