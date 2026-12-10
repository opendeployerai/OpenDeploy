// Thin command-line adapter over `release.mjs` for the Release_Workflow.
// Each command prints its result to stdout; failures print to stderr and
// exit 1. Usage: node scripts/release/cli.mjs <command> [args]
//
//   validate-version <version>
//   preflight <state-json>                 prints proceed | resume
//   node-hash <SHASUMS256.txt> <file> [listed-name]    prints the expected hash
//   verify-node <SHASUMS256.txt> <file> [listed-name]  fails unless the file matches
//   dist-tag <true|false>
//   checksums <file>...                    prints SHA256SUMS.txt content
//   notes <input-json>                     input.commitsLog: `git log --format=%H%x09%s` text
//   summary <input-json>

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  distTag,
  isValidReleaseVersion,
  nodeHashFor,
  parseGitLog,
  releasePreflight,
  renderChecksums,
  renderReleaseNotes,
  renderSummary,
} from './release.mjs'

/** @param {string} file */
async function sha256File(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex')
}

/** @param {string} message */
function fail(message) {
  process.stderr.write(`${message}\n`)
  process.exit(1)
}

const [command, ...args] = process.argv.slice(2)

switch (command) {
  case 'validate-version':
    if (!isValidReleaseVersion(args[0])) fail(`Release version "${args[0] ?? ''}" is not a valid semantic version.`)
    process.stdout.write(`${args[0]}\n`)
    break
  case 'preflight': {
    const result = releasePreflight(JSON.parse(args[0] ?? '{}'))
    if (result.action === 'fail') fail(result.reason)
    process.stdout.write(`${result.action}\n`)
    break
  }
  case 'node-hash':
  case 'verify-node': {
    const [sums, target] = args
    if (!sums || !target) fail(`Usage: ${command} <SHASUMS256.txt> <file>`)
    // SHASUMS256.txt may list a path such as `win-x64/node.exe`; pass it as a third arg.
    const name = args[2] ?? path.basename(target)
    const expected = nodeHashFor(await readFile(sums, 'utf8'), name)
    if (expected === null) fail(`${name} is not listed in ${sums}.`)
    if (command === 'verify-node') {
      const actual = await sha256File(target)
      if (actual !== expected) fail(`SHA-256 mismatch for ${name}: expected ${expected}, got ${actual}.`)
    }
    process.stdout.write(`${expected}\n`)
    break
  }
  case 'dist-tag':
    process.stdout.write(`${distTag(args[0] === 'true')}\n`)
    break
  case 'checksums': {
    const map = new Map()
    for (const file of args) map.set(path.basename(file), await sha256File(file))
    process.stdout.write(renderChecksums(map))
    break
  }
  case 'notes': {
    const input = JSON.parse(args[0] ?? '{}')
    const commits = input.commits ?? parseGitLog(input.commitsLog ?? '')
    process.stdout.write(renderReleaseNotes({ ...input, commits }))
    break
  }
  case 'summary':
    process.stdout.write(renderSummary(JSON.parse(args[0] ?? '{}')))
    break
  default:
    fail(`Unknown command: ${command ?? '(none)'}`)
}
