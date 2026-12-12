import Link from 'next/link'
import { Bot } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'

export const AGENT_ACCESS_PATH = '/settings/agent'

/** Header link to the Agent access settings screen (R24.1). */
export function AgentAccessLink() {
  return (
    <Link href={AGENT_ACCESS_PATH} className={buttonVariants({ variant: 'outline' })}>
      <Bot aria-hidden />
      Agent access
    </Link>
  )
}
