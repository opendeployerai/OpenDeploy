#!/usr/bin/env node
// Launcher for the bundled CLI. Build it first with `pnpm build:cli`.
import { main } from '../dist/cli/opendeploy.mjs'

process.exitCode = await main(process.argv.slice(2))
