#!/usr/bin/env node
// A stand-in for the Salesforce CLI used by lib/salesforce/cli-runner.test.ts.
// The first argument selects the behaviour; the runner appends --json.
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const [mode, ...rest] = process.argv.slice(2)
const print = (value) => process.stdout.write(JSON.stringify(value))

switch (mode) {
  case 'echo': {
    const envKeys = ['SF_DISABLE_TELEMETRY', 'SF_AUTOUPDATE_DISABLE', 'SF_SKIP_NEW_VERSION_CHECK', 'FORCE_COLOR']
    print({
      status: 0,
      result: {
        argv: process.argv.slice(2),
        env: Object.fromEntries(envKeys.map((key) => [key, process.env[key] ?? null])),
        cwd: process.cwd(),
      },
      warnings: ['a warning'],
    })
    break
  }
  case 'fail':
    print({ status: 1, name: 'INVALID_TYPE', message: 'Unknown metadata type Foo', exitCode: 1 })
    process.exitCode = 1
    break
  case 'fail-status-only':
    // Exit code 0 but a non-zero JSON status.
    print({ status: 1, name: 'NoOrgFound', message: 'No org configuration found' })
    break
  case 'crash':
    process.stderr.write('Error: something exploded\n    at somewhere\n')
    process.exitCode = 2
    break
  case 'garbage':
    process.stdout.write('this is not json')
    break
  case 'secret':
    print({
      status: 0,
      result: {
        username: 'admin@example.com',
        accessToken: '00D000000000001!AQEAQFakeTokenValueThatIsLongEnoughToMatch1234567890',
        sfdxAuthUrl: 'force://PlatformCLI::5Aep861secret@example.my.salesforce.com',
        note: 'url force://PlatformCLI::5Aep861secret@example.my.salesforce.com end',
      },
    })
    break
  case 'secret-fail':
    print({
      status: 1,
      name: 'AuthError',
      message: 'bad token 00D000000000001!AQEAQFakeTokenValueThatIsLongEnoughToMatch1234567890',
    })
    process.exitCode = 1
    break
  case 'hang':
    setInterval(() => {}, 1000)
    break
  case 'sleep': {
    // sleep <ms> <logDir>: records start and end times for the concurrency test.
    const [ms, logDir] = rest
    const start = Date.now()
    setTimeout(() => {
      writeFileSync(path.join(logDir, `${process.pid}.json`), JSON.stringify({ start, end: Date.now() }))
      print({ status: 0, result: { pid: process.pid } })
    }, Number(ms))
    break
  }
  case 'project': {
    // project generate --name <name> --output-dir <dir>: writes a minimal standard project.
    // The name `fail-generate` makes the command fail without writing anything.
    const flag = (name) => {
      const index = rest.indexOf(name)
      return index === -1 ? undefined : rest[index + 1]
    }
    const name = flag('--name')
    const outputDir = flag('--output-dir') ?? '.'
    if (rest[0] !== 'generate' || !name) {
      print({ status: 1, name: 'UnknownMode', message: `fake-sf: unsupported project command` })
      process.exitCode = 1
      break
    }
    if (name === 'fail-generate') {
      print({ status: 1, name: 'GenerateFailed', message: 'Could not generate the project' })
      process.exitCode = 1
      break
    }
    const root = path.resolve(outputDir, name)
    mkdirSync(path.join(root, 'force-app', 'main', 'default'), { recursive: true })
    const project = {
      packageDirectories: [{ path: 'force-app', default: true }],
      name,
      namespace: '',
      sfdcLoginUrl: 'https://login.salesforce.com',
      sourceApiVersion: '62.0',
    }
    writeFileSync(path.join(root, 'sfdx-project.json'), JSON.stringify(project, null, 2))
    writeFileSync(path.join(root, '.forceignore'), '**/jsconfig.json\n')
    print({ status: 0, result: { outputDir: path.resolve(outputDir), created: [`${name}/sfdx-project.json`] } })
    break
  }
  default:
    print({ status: 1, name: 'UnknownMode', message: `fake-sf: unknown mode ${mode}` })
    process.exitCode = 1
}
