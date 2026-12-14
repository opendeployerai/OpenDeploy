#!/usr/bin/env node
// A stand-in for the Salesforce CLI used by lib/salesforce/cli-gateway.test.ts.
//
// It answers real command lines (`org list`, `data query`, ...) from a scenario
// file named by FAKE_SF_SCENARIO:
//   { "<command words>": { "fixture"?: "<file in sf-gateway/>", "json"?: {...}, "exitCode"?: n, "delayMs"?: n } }
// `org list metadata` is looked up as "org list metadata <Type>" first, then "org list metadata".
// `data query` is looked up as "data query <SOQL>" first, then "data query".
// When FAKE_SF_LOG names a folder, each call writes { argv, cwd, start, end } there.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const start = Date.now()

const words = []
for (const arg of argv) {
  if (arg.startsWith('-')) break
  words.push(arg)
}
const base = words.join(' ')
const flag = (name) => {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}
const keys =
  base === 'org list metadata'
    ? [`${base} ${flag('--metadata-type')}`, base]
    : base === 'data query'
      ? [`${base} ${flag('--query')}`, base]
      : [base]

const scenario = process.env.FAKE_SF_SCENARIO
  ? JSON.parse(readFileSync(process.env.FAKE_SF_SCENARIO, 'utf8'))
  : {}
const entry = keys.map((key) => scenario[key]).find((value) => value !== undefined)

const respond = () => {
  // "writes": [{ "path": "<relative to cwd>", "content": "..." }] simulates files the CLI
  // writes before it answers (or fails), for Project_Retrieve tests.
  for (const file of entry?.writes ?? []) {
    const target = path.resolve(process.cwd(), file.path)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, file.content)
  }
  let json
  if (entry === undefined) {
    json = { status: 1, name: 'FakeSfNoScenario', message: `fake-sf-gateway: no response for "${base}"` }
  } else if (entry.fixture) {
    json = JSON.parse(readFileSync(path.join(here, 'sf-gateway', entry.fixture), 'utf8'))
  } else {
    json = entry.json
  }
  if (process.env.FAKE_SF_LOG) {
    const record = { argv, cwd: process.cwd(), start, end: Date.now() }
    writeFileSync(
      path.join(process.env.FAKE_SF_LOG, `${process.pid}-${start}-${Math.random().toString(36).slice(2)}.json`),
      JSON.stringify(record),
    )
  }
  process.stdout.write(JSON.stringify(json))
  process.exitCode = entry?.exitCode ?? (json && json.status !== 0 ? 1 : 0)
}

const delay = entry?.delayMs ?? 0
if (delay > 0) setTimeout(respond, delay)
else respond()
