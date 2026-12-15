// npm tarball smoke check (task 18.3; R14.8). Runs on Windows, Linux and macOS.
//
//   node scripts/smoke-npm.mjs --tarball <path.tgz> [--timeout <seconds>]
//
// 1. Installs the tarball globally into a clean temp prefix
//    (`npm install -g --prefix <temp>/prefix --cache <temp>/npm-cache <tarball>`),
//    with every inherited npm_config_* variable removed so the user's npm settings
//    (and pnpm's, when started from a pnpm script) do not leak in.
// 2. Checks the installed `opendeploy` command: `--help` exits 0 and prints the
//    usage; `start --port abc` exits 2.
// 3. Runs the installed `opendeploy start --no-open --port <free port>` from an
//    unrelated temp folder with OPENDEPLOY_ORG_SOURCE=sample and a temp
//    OPENDEPLOY_DATA_DIR (PORT, HOSTNAME and other OPENDEPLOY_* variables
//    removed), and fails unless it prints its URL and `GET /` answers with a
//    status below 500 within the timeout (default 120 s), counted from the spawn.
// 4. Stops it. On Linux and macOS it sends SIGINT (what Ctrl+C sends) and expects
//    exit code 0. On Windows a console Ctrl+C cannot be sent to a child without
//    sharing its console, so the process tree is killed (taskkill /T /F).
// 5. Fails if any process started from the temp prefix is still running.
//
// Always cleans up the temp folder. Exits 1 on any failure, with the tail of the
// relevant output.
//
// On Windows `npm` and the installed `opendeploy` are .cmd shims, which Node can
// only start through cmd.exe. Only fixed arguments, numbers and paths that pass a
// strict character check (and are then double-quoted) reach the command line.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'

const isWindows = process.platform === 'win32'

function log(message) {
  process.stdout.write(`[smoke-npm] ${message}\n`)
}

class SmokeFailure extends Error {}

function fail(message) {
  throw new SmokeFailure(message)
}

function parseArgs(argv) {
  const options = { tarball: null, timeoutMs: 120_000 }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--tarball') options.tarball = path.resolve(argv[++i] ?? '')
    else if (arg === '--timeout') options.timeoutMs = Number(argv[++i]) * 1000
    else fail(`Unknown argument: ${arg}`)
  }
  if (!options.tarball) fail('Usage: node scripts/smoke-npm.mjs --tarball <path.tgz> [--timeout <seconds>]')
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) fail('--timeout must be a positive number of seconds')
  return options
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`

/** Paths placed on a cmd.exe command line: only plain path characters, then double-quoted. */
const SAFE_PATH = /^[A-Za-z0-9 _.,:\\/()~+-]+$/

function shellPath(p) {
  if (!SAFE_PATH.test(p)) fail(`Path has characters this check will not pass to a shell: ${JSON.stringify(p)}`)
  return isWindows ? `"${p}"` : p
}

/**
 * Starts `command` with `args`. On Windows it goes through cmd.exe (needed for
 * .cmd shims); every argument must be a fixed string, a number, or come from
 * shellPath().
 */
function start(command, args, options) {
  if (isWindows) {
    for (const arg of args) {
      if (!/^("[^"%^&|<>!]*"|[A-Za-z0-9_.:=-]+)$/.test(arg)) fail(`Refusing to pass ${JSON.stringify(arg)} to cmd.exe`)
    }
    return spawn([command, ...args].join(' '), { ...options, shell: true, windowsHide: true })
  }
  return spawn(command, args, options)
}

/** Keeps the last lines of output for failure messages. */
function outputTail(limit = 60) {
  const lines = []
  let partial = ''
  return {
    push(chunk) {
      const parts = (partial + chunk.toString('utf8')).split(/\r?\n/)
      partial = parts.pop() ?? ''
      for (const line of parts) {
        lines.push(line)
        if (lines.length > limit) lines.shift()
      }
    },
    text: () => [...lines, partial].filter(Boolean).join('\n'),
  }
}

/** Runs to completion and returns the exit code and output tail. */
function run(command, args, { env, cwd, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = start(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    const tail = outputTail()
    child.stdout.on('data', (chunk) => tail.push(chunk))
    child.stderr.on('data', (chunk) => tail.push(chunk))
    const timer = setTimeout(() => {
      killTree(child.pid)
      reject(new SmokeFailure(`${command} ${args.join(' ')} did not finish within ${seconds(timeoutMs)}. Output:\n${tail.text()}`))
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, output: tail.text() })
    })
  })
}

function killTree(pid) {
  if (!pid) return
  try {
    if (isWindows) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    else process.kill(-pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

/** PIDs of running processes whose command line mentions `dir` (other than this one). */
function processesMentioning(dir) {
  const needle = path.resolve(dir)
  if (isWindows) {
    const literal = needle.replace(/'/g, "''")
    const script = `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.IndexOf('${literal}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { $_.ProcessId }`
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true })
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map(Number).filter((pid) => pid !== process.pid)
  }
  const out = execFileSync('ps', ['-Ao', 'pid=,command='], { encoding: 'utf8' })
  return out
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(.*)$/))
    .filter((m) => m && m[2].includes(needle) && !m[2].startsWith('ps '))
    .map((m) => Number(m[1]))
    .filter((pid) => pid !== process.pid)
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

/** The inherited environment without server, OpenDeployer or npm settings. */
function cleanEnv(extra = {}) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase()
    if (['PORT', 'HOSTNAME', 'NODE_OPTIONS', 'NODE_PATH', 'INIT_CWD'].includes(upper)) continue
    if (upper.startsWith('OPENDEPLOY_') || upper.startsWith('NPM_CONFIG_') || upper.startsWith('NPM_PACKAGE_') || upper.startsWith('PNPM_')) continue
    if (upper === 'NPM_LIFECYCLE_EVENT' || upper === 'NPM_LIFECYCLE_SCRIPT' || upper === 'NPM_EXECPATH' || upper === 'NPM_NODE_EXECPATH') continue
    env[key] = value
  }
  return { ...env, NEXT_TELEMETRY_DISABLED: '1', ...extra }
}

async function smokeStart({ bin, env, workDir, timeoutMs, started }) {
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  log(`Starting: opendeploy start --no-open --port ${port} (sample mode, cwd ${workDir})`)
  const begin = Date.now()
  const child = start(bin, ['start', '--no-open', '--port', String(port)], {
    cwd: workDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Own process group on POSIX, so the whole tree can be killed if needed.
    detached: !isWindows,
  })
  started.add(child.pid)
  const tail = outputTail()
  let urlAt = null
  const urlLine = `OpenDeployer is running at ${origin}`
  child.stdout.on('data', (chunk) => {
    tail.push(chunk)
    if (urlAt === null && tail.text().includes(urlLine)) urlAt = Date.now() - begin
  })
  child.stderr.on('data', (chunk) => tail.push(chunk))
  let exited = null
  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve((exited = { code, signal })))
    child.on('error', (error) => resolve((exited = { code: null, signal: null, error })))
  })

  let status = null
  while (Date.now() - begin < timeoutMs) {
    if (exited) fail(`opendeploy start exited before Ready (code ${exited.code}${exited.error ? `, ${exited.error.message}` : ''}). Output:\n${tail.text()}`)
    if (urlAt !== null) {
      try {
        const res = await fetch(`${origin}/`, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
        await res.body?.cancel()
        if (res.status < 500) {
          status = res.status
          break
        }
      } catch {
        // Not answering yet.
      }
    }
    await sleep(250)
  }
  const readyMs = Date.now() - begin
  if (status === null) {
    fail(
      `opendeploy start was not Ready within ${seconds(timeoutMs)} (${urlAt === null ? 'URL never printed' : `URL printed at ${seconds(urlAt)}, GET / never < 500`}). Output:\n${tail.text()}`,
    )
  }
  log(`Ready in ${seconds(readyMs)}: URL printed at ${seconds(urlAt)}, GET / -> ${status}`)

  const stopBegin = Date.now()
  let stopMethod
  if (isWindows) {
    stopMethod = 'taskkill /T /F (process tree)'
    killTree(child.pid)
    const result = await Promise.race([exitPromise, sleep(15_000).then(() => null)])
    if (!result) fail(`opendeploy start did not exit within 15 s of taskkill. Output:\n${tail.text()}`)
  } else {
    stopMethod = 'SIGINT'
    child.kill('SIGINT')
    const result = await Promise.race([exitPromise, sleep(20_000).then(() => null)])
    if (!result) {
      killTree(child.pid)
      fail(`opendeploy start did not exit within 20 s of SIGINT. Output:\n${tail.text()}`)
    }
    if (result.code !== 0) fail(`opendeploy start exited with code ${result.code} (signal ${result.signal}) after SIGINT, expected 0. Output:\n${tail.text()}`)
  }
  started.delete(child.pid)
  const stopMs = Date.now() - stopBegin
  log(`Stopped with ${stopMethod} in ${seconds(stopMs)}`)
  return { readyMs, urlMs: urlAt, status, stopMethod, stopMs }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (!existsSync(options.tarball) || !statSync(options.tarball).isFile()) fail(`Tarball not found: ${options.tarball}`)

  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'opendeploy-npm-smoke-'))
  const prefix = path.join(tempRoot, 'prefix')
  const cache = path.join(tempRoot, 'npm-cache')
  const dataDir = path.join(tempRoot, 'data')
  const workDir = path.join(tempRoot, 'work')
  for (const dir of [prefix, cache, dataDir, workDir]) mkdirSync(dir, { recursive: true })

  const started = new Set()
  const timings = {}
  try {
    log(`Tarball: ${options.tarball} (${(statSync(options.tarball).size / 1e6).toFixed(1)} MB)`)
    log(`Installing globally into ${prefix}`)
    const npmEnv = cleanEnv({ npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' })
    let begin = Date.now()
    const install = await run(
      isWindows ? 'npm.cmd' : 'npm',
      ['install', '-g', '--prefix', shellPath(prefix), '--cache', shellPath(cache), '--no-audit', '--no-fund', shellPath(options.tarball)],
      { env: npmEnv, cwd: workDir, timeoutMs: 600_000 },
    )
    timings.installMs = Date.now() - begin
    if (install.code !== 0) fail(`npm install exited with code ${install.code}. Output:\n${install.output}`)
    log(`Installed in ${seconds(timings.installMs)}`)

    const bin = isWindows ? path.join(prefix, 'opendeploy.cmd') : path.join(prefix, 'bin', 'opendeploy')
    if (!existsSync(bin)) fail(`npm did not create the opendeploy command at ${bin}. npm output:\n${install.output}`)
    const binCommand = shellPath(bin)
    const env = cleanEnv({ OPENDEPLOY_ORG_SOURCE: 'sample', OPENDEPLOY_DATA_DIR: dataDir })

    begin = Date.now()
    const help = await run(binCommand, ['--help'], { env, cwd: workDir, timeoutMs: 60_000 })
    if (help.code !== 0) fail(`opendeploy --help exited with code ${help.code}. Output:\n${help.output}`)
    if (!help.output.includes('opendeploy start')) fail(`opendeploy --help did not print the usage. Output:\n${help.output}`)
    const badPort = await run(binCommand, ['start', '--port', 'abc'], { env, cwd: workDir, timeoutMs: 60_000 })
    if (badPort.code !== 2) fail(`opendeploy start --port abc exited with code ${badPort.code}, expected 2. Output:\n${badPort.output}`)
    timings.cliChecksMs = Date.now() - begin
    log(`opendeploy --help exits 0; start --port abc exits 2 (${seconds(timings.cliChecksMs)})`)

    timings.start = await smokeStart({ bin: binCommand, env, workDir, timeoutMs: options.timeoutMs, started })

    // Give the OS a moment to reap the tree, then look for anything left from the prefix.
    let leftovers = []
    const deadline = Date.now() + 10_000
    do {
      await sleep(500)
      leftovers = processesMentioning(prefix)
    } while (leftovers.length > 0 && Date.now() < deadline)
    if (leftovers.length > 0) {
      leftovers.forEach(killTree)
      fail(`Processes still running from ${prefix} after stopping: ${leftovers.join(', ')}`)
    }
    log('No processes left running from the install')
    log(`PASS ${JSON.stringify(timings)}`)
  } finally {
    for (const pid of started) killTree(pid)
    for (const pid of processesMentioning(prefix)) killTree(pid)
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
    if (existsSync(tempRoot)) log(`Could not remove temp folder ${tempRoot}`)
  }
}

main().catch((error) => {
  log(`FAIL ${error instanceof SmokeFailure ? error.message : (error?.stack ?? String(error))}`)
  process.exitCode = 1
})
