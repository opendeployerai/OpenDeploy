import Link from 'next/link'
import { Settings } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'

export const ENVIRONMENT_SETTINGS_PATH = '/settings/environments'

/** Header link to the environment settings screen. */
export function SettingsLink() {
  return (
    <Link href={ENVIRONMENT_SETTINGS_PATH} className={buttonVariants({ variant: 'outline' })}>
      <Settings aria-hidden />
      Environments
    </Link>
  )
}
