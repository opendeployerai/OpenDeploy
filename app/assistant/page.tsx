import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { DeploymentAssistant } from '@/components/deployment-assistant'
import { createClient } from '@/lib/supabase/server'

export const metadata: Metadata = {
  title: 'AI assistant · OpenDeploy',
  description: 'Plan and validate Salesforce deployments with the OpenDeploy AI assistant.',
}

export default async function AssistantPage() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const name =
    (typeof user.user_metadata?.display_name === 'string' && user.user_metadata.display_name) ||
    user.email ||
    'OpenDeploy user'

  return <DeploymentAssistant userName={name} />
}
