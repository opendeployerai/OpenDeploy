import { redirect } from 'next/navigation'
import type { ReactNode } from 'react'
import { AssistantPanelProvider } from '@/components/assistant-panel'
import { createClient } from '@/lib/supabase/server'

// Shared shell for signed-in pages. Keeping the assistant panel in a layout
// means it stays open, with its conversation, while the user moves between pages.
export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  return <AssistantPanelProvider>{children}</AssistantPanelProvider>
}
