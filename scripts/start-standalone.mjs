// Runs the production build for `pnpm start`.
//
// With `output: 'standalone'` Next.js refuses `next start`, so this script runs
// `.next/standalone/server.js` directly. It keeps the old `next start -H 127.0.0.1`
// behaviour: binds to 127.0.0.1, uses PORT or 3000, and
// loads the repo-root .env files the same way `next start` did.
import { cpSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const standalone = join(root, '.next', 'standalone')
const serverJs = join(standalone, 'server.js')

if (!existsSync(serverJs)) {
  console.error('No production build found at .next/standalone/server.js. Run `pnpm build` first.')
  process.exit(1)
}

// The standalone output does not include static assets or public/; copy them in.
const staticSrc = join(root, '.next', 'static')
if (existsSync(staticSrc)) {
  cpSync(staticSrc, join(standalone, '.next', 'static'), { recursive: true })
}
const publicSrc = join(root, 'public')
if (existsSync(publicSrc)) {
  cpSync(publicSrc, join(standalone, 'public'), { recursive: true })
}

// Same precedence as Next.js in production. process.loadEnvFile never overrides
// variables that are already set, so earlier files and the real environment win.
for (const file of ['.env.production.local', '.env.local', '.env.production', '.env']) {
  const path = join(root, file)
  if (existsSync(path)) process.loadEnvFile(path)
}

const env = {
  ...process.env,
  NODE_ENV: 'production',
  // Always loopback, like the old `-H 127.0.0.1`. Shells often export HOSTNAME
  // as the machine name, so it is not taken from the environment.
  HOSTNAME: '127.0.0.1',
  PORT: process.env.PORT || '3000',
}

const child = spawn(process.execPath, [serverJs], { cwd: root, env, stdio: 'inherit' })
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal))
}
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 0)
})
