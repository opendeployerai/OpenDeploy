import { redirect } from 'next/navigation'

// OpenDeployer runs locally with no sign-in, so the root opens the dashboard (Req 1.1).
export default function HomePage() {
  redirect('/dashboard')
}
