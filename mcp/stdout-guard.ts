// Stdout protection for the stdio transport (R1.3; design "stdio start-up",
// step 1). Standard output carries only MCP frames, so before the stdio graph
// is loaded `protectStdout` sends `console.log`, `info`, `debug`, and `warn`,
// and any direct `process.stdout.write`, to stderr. The SDK transport gets the
// real write through the returned sink.
//
// This module imports nothing with side effects and does nothing on import;
// `cli/main.ts` calls `protectStdout` before it lazily imports `mcp/stdio.ts`,
// and `runStdio` calls it again (idempotent) as its first step.

import { format } from 'node:util'

/** The narrow Writable the SDK's StdioServerTransport uses: `write` and `once('drain')`. */
export type StdoutSink = {
  write(chunk: string): boolean
  once(event: 'drain', listener: () => void): unknown
  /** Calls `done` once every earlier write has been handed to the OS. */
  flush?(done: () => void): void
}

type ConsoleLike = Pick<Console, 'log' | 'info' | 'debug' | 'warn'>
type WritableLike = {
  write: (...args: never[]) => boolean
  once(event: string, listener: () => void): unknown
}

export type ProtectStdoutTargets = {
  console?: ConsoleLike
  stdout?: WritableLike
  stderr?: { write(chunk: string): boolean }
}

const GUARD_KEY = Symbol.for('opendeploy.stdoutGuard')
type Guarded = { [GUARD_KEY]?: StdoutSink }

/**
 * Redirects the console methods and `stdout.write` to stderr and returns a
 * sink that writes to the real stdout. Calling it again on the same stdout
 * returns the first sink and changes nothing.
 */
export function protectStdout(targets: ProtectStdoutTargets = {}): StdoutSink {
  const con = targets.console ?? console
  const stdout = (targets.stdout ?? process.stdout) as WritableLike & Guarded
  const stderr = targets.stderr ?? process.stderr

  const existing = stdout[GUARD_KEY]
  if (existing) return existing

  const realWrite = (stdout.write as unknown as (chunk: string, done?: () => void) => boolean).bind(stdout)
  const toStderr = (...args: unknown[]): void => {
    stderr.write(`${format(...args)}\n`)
  }
  con.log = toStderr
  con.info = toStderr
  con.debug = toStderr
  con.warn = toStderr
  // A direct write from a domain module lands on stderr rather than in a frame.
  ;(stdout as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]): boolean => {
    const callback = rest.find((arg) => typeof arg === 'function') as ((error?: Error | null) => void) | undefined
    const ok = stderr.write(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'))
    callback?.(null)
    return ok
  }

  const sink: StdoutSink = {
    write: (chunk) => realWrite(chunk),
    once: (event, listener) => stdout.once(event, listener),
    // Writes complete in order, so an empty write's callback follows every earlier one.
    flush: (done) => void realWrite('', () => done()),
  }
  stdout[GUARD_KEY] = sink
  return sink
}
