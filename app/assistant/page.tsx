import { redirect } from 'next/navigation'

// The assistant now opens as a side panel. Old links land on the dashboard with it open.
export default function AssistantPage() {
  redirect('/dashboard?ask=1')
}
