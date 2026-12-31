// Renders review stills: node scripts/stills.mjs [compositionId] [frame,frame,...]
import { bundle } from '@remotion/bundler'
import { renderStill, selectComposition } from '@remotion/renderer'
import { mkdirSync } from 'node:fs'
import path from 'node:path'

const ids = (process.argv[2] ?? 'Launch16x9').split(',')
const frames = (process.argv[3] ?? '150,420,560,900,1040,1260,1420,1700').split(',').map(Number)
mkdirSync('stills', { recursive: true })
const serveUrl = await bundle({ entryPoint: path.resolve('src/index.ts') })
for (const id of ids) {
  const composition = await selectComposition({ serveUrl, id })
  for (const frame of frames) {
    const output = `stills/${id}-${String(frame).padStart(4, '0')}.png`
    await renderStill({ composition, serveUrl, frame, output, scale: id === 'Launch16x9' ? 0.5 : 0.5 })
    console.log(output)
  }
}
