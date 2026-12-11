import { connection } from 'next/server'
import type { ReactNode } from 'react'
import { AppSidebar } from '@/components/app-sidebar'
import { AssistantPanelProvider } from '@/components/assistant-panel'
import { getPublicConfig } from '@/lib/config'

// Shared shell for the workspace pages: the sidebar on the left and the page on
// the right. Keeping the assistant panel in a layout means it stays open, with
// its conversation, while the user moves between pages.
export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  // Read the AI settings at request time, not build time. Only the boolean
  // crosses to the browser; the API key stays on the server (Req 12.4).
  await connection()
  const { assistantEnabled } = getPublicConfig()
  return (
    <AssistantPanelProvider assistantEnabled={assistantEnabled}>
      <div className="flex min-h-screen">
        <AppSidebar />
        <div className="min-w-0 flex-1">{children}</div>
      </div>
    </AssistantPanelProvider>
  )
}
