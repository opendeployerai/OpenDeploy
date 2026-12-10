/**
 * Server_Log (R5.10, R5.11): the Desktop_Shell appends the Server_Process
 * stdout and stderr to `<Data_Directory>/logs/desktop-server.log`.
 *
 * Rotation runs once, at Desktop_App start, before anything is written: when
 * the log is larger than 5 MB it is renamed to `desktop-server.1.log`,
 * replacing any older copy. The decision is the pure `shouldRotateServerLog`;
 * `rotateServerLog` and `openServerLog` are thin `node:fs` adapters.
 */
import fs from 'node:fs'
import path from 'node:path'

export const SERVER_LOG_FILE = 'desktop-server.log'
export const ROTATED_SERVER_LOG_FILE = 'desktop-server.1.log'
/** 5 MB. */
export const SERVER_LOG_MAX_BYTES = 5 * 1024 * 1024

export type ServerLogStream = 'stdout' | 'stderr'

/** True when a log of `sizeBytes` exceeds the limit and must be rotated (R5.11). */
export function shouldRotateServerLog(sizeBytes: number | null, maxBytes: number = SERVER_LOG_MAX_BYTES): boolean {
  return sizeBytes !== null && sizeBytes > maxBytes
}

export function serverLogPath(logDir: string): string {
  return path.join(logDir, SERVER_LOG_FILE)
}

function fileSize(file: string): number | null {
  try {
    return fs.statSync(file).size
  } catch {
    return null
  }
}

/**
 * Renames an oversized Server_Log to `desktop-server.1.log`, replacing an
 * older copy. Returns true when it rotated. Creates `logDir` if needed.
 */
export function rotateServerLog(logDir: string, maxBytes: number = SERVER_LOG_MAX_BYTES): boolean {
  fs.mkdirSync(logDir, { recursive: true })
  const current = serverLogPath(logDir)
  if (!shouldRotateServerLog(fileSize(current), maxBytes)) return false
  // `renameSync` replaces an existing target on every platform Node supports.
  fs.renameSync(current, path.join(logDir, ROTATED_SERVER_LOG_FILE))
  return true
}

export interface ServerLogWriter {
  readonly path: string
  /** Appends raw Server_Process output. */
  write(stream: ServerLogStream, chunk: string): void
  /** Appends one Desktop_Shell line, prefixed with a timestamp. */
  note(message: string): void
  /** Flushes and closes the file. */
  close(): Promise<void>
}

/** Opens the Server_Log for appending. Rotate first with `rotateServerLog`. */
export function openServerLog(logDir: string, now: () => Date = () => new Date()): ServerLogWriter {
  fs.mkdirSync(logDir, { recursive: true })
  const file = serverLogPath(logDir)
  const out = fs.createWriteStream(file, { flags: 'a', encoding: 'utf8' })
  let closed = false
  // A failing log must never take the Desktop_Shell down.
  out.on('error', () => {
    closed = true
  })
  const append = (text: string) => {
    if (!closed) out.write(text)
  }
  return {
    path: file,
    // Output is kept as the server wrote it; stdout and stderr share the file.
    write(_stream, chunk) {
      append(chunk)
    },
    note(message) {
      append(`[desktop ${now().toISOString()}] ${message}\n`)
    },
    close() {
      if (closed) return Promise.resolve()
      closed = true
      return new Promise((resolve) => out.end(() => resolve()))
    },
  }
}
