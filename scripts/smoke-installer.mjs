// Installer smoke check on Windows (task 15.2, reused by CI in 18.3; R5.12, R14.7, R11.8).
//
//   node scripts/smoke-installer.mjs [--installer <path>] [--timeout <seconds>] [--skip-shell]
//
// 1. Refuses to run if OpenDeployer is already installed for this user (Installed
//    apps entry, %LOCALAPPDATA%\Programs\OpenDeploy, or the Start menu shortcut),
//    so a real install is never overwritten or uninstalled.
// 2. Installs the Installer silently (`/S`) into a temp folder (`/D=<dir>`, which
//    electron-builder's per-user NSIS template honors).
// 3. Starts `resources\node\node.exe resources\server\desktop-entry.cjs` (Bundled_Node
//    and Server_Bundle) in sample mode with HOSTNAME=127.0.0.1, a free PORT, a temp
//    OPENDEPLOY_DATA_DIR and a temp working folder, and fails unless `GET /` answers
//    with a status below 500 within the timeout (default 120 s).
//    "Offline" (R5.12): a runner cannot really drop its network, so the server is
//    started with every proxy variable pointing at a closed port
//    (http://127.0.0.1:9) and NODE_USE_ENV_PROXY=1, so any outbound HTTP(S) request
//    made through Node's http/https/fetch fails fast instead of reaching the
//    network. NODE_PATH and NODE_OPTIONS are cleared and the working folder is
//    outside the repository, so the server can only use its own node_modules.
// 4. Unless --skip-shell: runs the installed OpenDeploy.exe with
//    OPENDEPLOY_DESKTOP_QUIT_AFTER_READY=1 and a temp --user-data-dir, and fails
//    unless it prints `ready` within the timeout and then `stopped` and exits 0.
// 5. Uninstalls silently and checks that the install folder, the Installed apps
//    entry and the Start menu shortcut are gone while the Data_Directory is kept.
// 6. Fails if any process from the install folder is still running.
//
// Always cleans up: stops started processes, uninstalls if still installed, and
// removes the temp folders. Exits 1 on any failure.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PRODUCT = 'OpenDeploy'
/** Display name: Start menu shortcut and Installed apps entry. */
const DISPLAY_NAME = 'OpenDeployer'
const UNINSTALL_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
const DEAD_PROXY = 'http://127.0.0.1:9'

function log(message) {
  process.stdout.write(`[smoke-installer] ${message}\n`)
}

class SmokeFailure extends Error {}

function fail(message) {
  throw new SmokeFailure(message)
}

function parseArgs(argv) {
  const version = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version
  const options = {
    installer: path.join(repoRoot, 'dist', 'installer', `${PRODUCT}-Setup-${version}.exe`),
    timeoutMs: 120_000,
    shell: true,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--installer') options.installer = path.resolve(argv[++i] ?? '')
    else if (arg === '--timeout') options.timeoutMs = Number(argv[++i]) * 1000
    else if (arg === '--skip-shell') options.shell = false
    else fail(`Unknown argument: ${arg}`)
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) fail('--timeout must be a positive number of seconds')
  return options
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`

function defaultInstallDir() {
  return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', PRODUCT)
}

function startMenuShortcut() {
  const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${DISPLAY_NAME}.lnk`)
}

/** Installed apps entries (HKCU Uninstall) whose names or values mention OpenDeployer. */
function uninstallEntries() {
  try {
    const out = execFileSync('reg', ['query', UNINSTALL_KEY, '/s', '/f', PRODUCT, '/d'], { encoding: 'utf8', windowsHide: true })
    return out.split(/\r?\n/).filter((line) => line.startsWith('HKEY_'))
  } catch (error) {
    // reg exits 1 when nothing matches.
    if (error.status === 1) return []
    throw error
  }
}

function existingInstallSigns() {
  const signs = uninstallEntries().map((key) => `registry: ${key}`)
  if (existsSync(defaultInstallDir())) signs.push(`folder: ${defaultInstallDir()}`)
  if (existsSync(startMenuShortcut())) signs.push(`shortcut: ${startMenuShortcut()}`)
  return signs
}

/** PIDs of running processes whose executable is inside `dir`. */
function processesUnder(dir) {
  const prefix = `${path.resolve(dir)}\\`.replace(/'/g, "''")
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${prefix}', [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { $_.ProcessId }`
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true })
  return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map(Number)
}

function killTree(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  } catch {
    // Already gone.
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** Runs a process to completion; `verbatim` passes `args` unquoted (needed for NSIS `/D=`). */
function run(file, args, { timeoutMs, verbatim = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: verbatim })
    const timer = setTimeout(() => {
      killTree(child.pid)
      reject(new SmokeFailure(`${path.basename(file)} did not finish within ${seconds(timeoutMs)}`))
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

/** Keeps the last lines of a child's output for failure messages. */
function outputTail(limit = 40) {
  const lines = []
  let partial = ''
  return {
    push(chunk, onLine) {
      const parts = (partial + chunk.toString('utf8')).split(/\r?\n/)
      partial = parts.pop() ?? ''
      for (const line of parts) {
        lines.push(line)
        if (lines.length > limit) lines.shift()
        onLine?.(line)
      }
    },
    text: () => [...lines, partial].filter(Boolean).join('\n'),
  }
}

/** Environment for anything started from the install: no inherited server settings, network routed to a dead proxy. */
function isolatedEnv(extra) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase()
    if (['PORT', 'HOSTNAME', 'NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE'].includes(upper)) continue
    if (upper.startsWith('OPENDEPLOY_') || upper.endsWith('_PROXY')) continue
    env[key] = value
  }
  return {
    ...env,
    HTTP_PROXY: DEAD_PROXY,
    HTTPS_PROXY: DEAD_PROXY,
    ALL_PROXY: DEAD_PROXY,
    NO_PROXY: '127.0.0.1,localhost',
    NODE_USE_ENV_PROXY: '1',
    NEXT_TELEMETRY_DISABLED: '1',
    ...extra,
  }
}

async function smokeServer({ installDir, dataDir, workDir, timeoutMs, started }) {
  const nodeExe = path.join(installDir, 'resources', 'node', 'node.exe')
  const entry = path.join(installDir, 'resources', 'server', 'desktop-entry.cjs')
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  log(`Starting Server_Process: ${nodeExe} ${entry} (PORT=${port}, sample mode, offline proxy)`)
  const begin = Date.now()
  const child = spawn(nodeExe, [entry], {
    cwd: workDir,
    env: isolatedEnv({ HOSTNAME: '127.0.0.1', PORT: String(port), OPENDEPLOY_ORG_SOURCE: 'sample', OPENDEPLOY_DATA_DIR: dataDir }),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  started.add(child.pid)
  const tail = outputTail()
  child.stdout.on('data', (chunk) => tail.push(chunk))
  child.stderr.on('data', (chunk) => tail.push(chunk))
  let exited = null
  const exitPromise = new Promise((resolve) => child.on('exit', (code, signal) => resolve((exited = { code, signal }))))
  child.on('error', (error) => {
    exited = { code: null, signal: null, error }
  })

  let status = null
  while (Date.now() - begin < timeoutMs) {
    if (exited) fail(`Server_Process exited before Ready (code ${exited.code}${exited.error ? `, ${exited.error.message}` : ''}). Output:\n${tail.text()}`)
    try {
      const res = await fetch(`${origin}/`, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
      await res.body?.cancel()
      if (res.status < 500) {
        status = res.status
        break
      }
    } catch {
      // Not listening yet.
    }
    await sleep(250)
  }
  const readyMs = Date.now() - begin
  if (status === null) {
    killTree(child.pid)
    fail(`Server_Process was not Ready within ${seconds(timeoutMs)}. Output:\n${tail.text()}`)
  }
  log(`Server_Process Ready in ${seconds(readyMs)} (GET / -> ${status})`)

  killTree(child.pid)
  await Promise.race([exitPromise, sleep(10_000)])
  started.delete(child.pid)
  return { readyMs, port, status }
}

async function smokeShell({ installDir, dataDir, userDataDir, timeoutMs, started }) {
  const exe = path.join(installDir, `${PRODUCT}.exe`)
  log(`Starting Desktop_Shell: ${exe} (OPENDEPLOY_DESKTOP_QUIT_AFTER_READY=1)`)
  const begin = Date.now()
  const child = spawn(exe, [`--user-data-dir=${userDataDir}`], {
    cwd: path.dirname(userDataDir),
    env: isolatedEnv({ OPENDEPLOY_DESKTOP_QUIT_AFTER_READY: '1', OPENDEPLOY_ORG_SOURCE: 'sample', OPENDEPLOY_DATA_DIR: dataDir }),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  started.add(child.pid)
  const tail = outputTail()
  const events = {}
  const onLine = (line) => {
    if (!line.startsWith('{')) return
    try {
      const value = JSON.parse(line)
      if (value.event && !events[value.event]) events[value.event] = { at: Date.now() - begin, value }
    } catch {
      // Not one of the shell's JSON lines.
    }
  }
  child.stdout.on('data', (chunk) => tail.push(chunk, onLine))
  child.stderr.on('data', (chunk) => tail.push(chunk))
  const exit = new Promise((resolve) => {
    child.on('exit', (code) => resolve({ code, at: Date.now() - begin }))
    child.on('error', (error) => resolve({ code: null, at: Date.now() - begin, error }))
  })
  const result = await Promise.race([exit, sleep(timeoutMs + 60_000).then(() => null)])
  started.delete(child.pid)
  if (!result) {
    killTree(child.pid)
    fail(`Desktop_Shell did not exit within ${seconds(timeoutMs + 60_000)}. Output:\n${tail.text()}`)
  }
  const ready = events.ready
  if (!ready) fail(`Desktop_Shell exited (code ${result.code}) without reporting ready. Output:\n${tail.text()}`)
  if (ready.at > timeoutMs) fail(`Desktop_Shell reached ready after ${seconds(ready.at)}, over the ${seconds(timeoutMs)} limit`)
  if (!events.stopped) fail(`Desktop_Shell did not report stopped. Output:\n${tail.text()}`)
  if (result.code !== 0) fail(`Desktop_Shell exited with code ${result.code}. Output:\n${tail.text()}`)
  log(`Desktop_Shell ready in ${seconds(ready.at)} at ${ready.value.origin}, stopped at ${seconds(events.stopped.at)}, exited 0 at ${seconds(result.at)}`)
  return { readyMs: ready.at, stoppedMs: events.stopped.at, exitMs: result.at, origin: ready.value.origin, version: ready.value.version }
}

async function uninstall(installDir, timeoutMs) {
  const uninstaller = path.join(installDir, `Uninstall ${PRODUCT}.exe`)
  const begin = Date.now()
  // The NSIS uninstaller copies itself to %TEMP% and returns at once, so wait for the folder to go.
  const code = await run(uninstaller, ['/S'], { timeoutMs })
  if (code !== 0) fail(`Uninstaller exited with code ${code}`)
  while (existsSync(installDir) && Date.now() - begin < timeoutMs) await sleep(250)
  if (existsSync(installDir)) fail(`Install folder still exists ${seconds(timeoutMs)} after uninstalling: ${installDir}`)
  // The registry entry is removed by the same uninstaller process; give it a moment after the folder.
  while (uninstallEntries().length > 0 && Date.now() - begin < timeoutMs) await sleep(250)
  return Date.now() - begin
}

async function main() {
  if (process.platform !== 'win32') fail('This smoke check runs on Windows only')
  const options = parseArgs(process.argv.slice(2))
  if (!existsSync(options.installer)) fail(`Installer not found: ${options.installer} (run pnpm build:desktop)`)

  const signs = existingInstallSigns()
  if (signs.length > 0) fail(`${PRODUCT} is already installed for this user; not touching it:\n  ${signs.join('\n  ')}`)

  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'opendeploy-smoke-'))
  const installDir = path.join(tempRoot, 'install')
  const dataDir = path.join(tempRoot, 'data')
  const workDir = path.join(tempRoot, 'work')
  const userDataDir = path.join(tempRoot, 'electron-user-data')
  for (const dir of [dataDir, workDir, userDataDir]) mkdirSync(dir, { recursive: true })
  const marker = path.join(dataDir, 'smoke-marker.txt')
  writeFileSync(marker, 'kept across uninstall\n')
  if (/\s/.test(installDir)) fail(`Temp path contains spaces, which NSIS /D= cannot take reliably: ${installDir}`)

  const started = new Set()
  let installed = false
  const timings = {}
  try {
    log(`Installer: ${options.installer} (${(statSync(options.installer).size / 1e6).toFixed(1)} MB)`)
    log(`Installing silently into ${installDir}`)
    let begin = Date.now()
    const installCode = await run(options.installer, ['/S', `/D=${installDir}`], { timeoutMs: 300_000, verbatim: true })
    timings.installMs = Date.now() - begin
    installed = existsSync(installDir) || uninstallEntries().length > 0
    if (installCode !== 0) fail(`Installer exited with code ${installCode}`)
    for (const rel of [`${PRODUCT}.exe`, `Uninstall ${PRODUCT}.exe`, 'resources/node/node.exe', 'resources/server/desktop-entry.cjs', 'resources/server/node_modules']) {
      if (!existsSync(path.join(installDir, rel))) fail(`Installed files missing ${rel} under ${installDir}`)
    }
    if (existsSync(defaultInstallDir())) fail(`Installer ignored /D= and wrote to ${defaultInstallDir()}`)
    if (uninstallEntries().length === 0) fail('Installer did not register an Installed apps entry')
    log(`Installed in ${seconds(timings.installMs)}`)
    // An NSIS install does not start the app when silent, but make sure.
    const strays = processesUnder(installDir)
    if (strays.length > 0) fail(`Processes started by the silent install: ${strays.join(', ')}`)

    timings.server = await smokeServer({ installDir, dataDir, workDir, timeoutMs: options.timeoutMs, started })
    if (options.shell) {
      // The shell gets a temp --user-data-dir so the user's own Desktop_Settings are not touched.
      const realSettings = path.join(process.env.APPDATA ?? '', PRODUCT, 'desktop-settings.json')
      const before = existsSync(realSettings) ? statSync(realSettings).mtimeMs : null
      timings.shell = await smokeShell({ installDir, dataDir, userDataDir, timeoutMs: options.timeoutMs, started })
      const after = existsSync(realSettings) ? statSync(realSettings).mtimeMs : null
      if (before !== after) log(`Warning: ${realSettings} changed during the shell run (--user-data-dir not honored?)`)
      if (!existsSync(path.join(userDataDir, 'desktop-settings.json'))) log(`Warning: no desktop-settings.json in ${userDataDir}`)
    }

    await sleep(500)
    const leftovers = processesUnder(installDir)
    if (leftovers.length > 0) {
      leftovers.forEach(killTree)
      fail(`Processes still running from the install folder after stopping: ${leftovers.join(', ')}`)
    }

    log('Uninstalling silently')
    timings.uninstallMs = await uninstall(installDir, 120_000)
    installed = false
    if (uninstallEntries().length > 0) fail(`Installed apps entry still present after uninstall: ${uninstallEntries().join(', ')}`)
    if (existsSync(startMenuShortcut())) fail(`Start menu shortcut still present after uninstall: ${startMenuShortcut()}`)
    if (!existsSync(marker)) fail(`Data_Directory was not kept by the uninstaller: ${dataDir}`)
    log(`Uninstalled in ${seconds(timings.uninstallMs)}; Data_Directory kept (${readdirSync(dataDir).join(', ')})`)
    log(`PASS ${JSON.stringify(timings)}`)
  } finally {
    for (const pid of started) killTree(pid)
    if (existsSync(installDir)) for (const pid of processesUnder(installDir)) killTree(pid)
    // The default folder did not exist before (checked above), so anything there is ours.
    for (const dir of [installDir, defaultInstallDir()]) {
      if (!existsSync(path.join(dir, `Uninstall ${PRODUCT}.exe`))) continue
      if (!installed && dir === installDir) continue
      for (const pid of processesUnder(dir)) killTree(pid)
      log(`Cleaning up: uninstalling ${dir}`)
      await uninstall(dir, 120_000).catch((error) => log(`Cleanup uninstall failed: ${error.message}`))
    }
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
    if (existsSync(tempRoot)) log(`Could not remove temp folder ${tempRoot}`)
  }
}

main().catch((error) => {
  log(`FAIL ${error instanceof SmokeFailure ? error.message : (error?.stack ?? String(error))}`)
  process.exitCode = 1
})
