import { cn } from '@/lib/utils'

/**
 * The horizontal OpenDeployer logo from `brand/` (served from `public/brand/`).
 * The app follows the system color scheme, so `<picture>` swaps in the white
 * logo when the system is in dark mode.
 */
export function BrandLogo({ className }: { className?: string }) {
  return (
    <picture>
      <source srcSet="/brand/rocket-logo-horizontal-white.svg" media="(prefers-color-scheme: dark)" />
      <img
        src="/brand/rocket-logo-horizontal.svg"
        alt="OpenDeployer"
        width={831.6}
        height={118.25}
        className={cn('h-7 w-auto', className)}
      />
    </picture>
  )
}
