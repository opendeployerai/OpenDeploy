import type { MetadataRoute } from 'next'

/** Web app manifest with the brand icons from `brand/` (copied to `public/brand/`). */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'OpenDeployer',
    short_name: 'OpenDeployer',
    description: 'A focused Salesforce deployment workspace with private, persistent AI assistant conversations.',
    start_url: '/',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: '#0f3256',
    icons: [
      { src: '/brand/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/brand/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/brand/icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
      { src: '/brand/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }
}
