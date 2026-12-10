/**
 * Last lines of the Server_Process error output for the Startup_Error_Window (R7.1).
 *
 * Lines are split on \n or \r\n. A single trailing newline ends the last line
 * rather than starting an empty one.
 */

export const STARTUP_ERROR_TAIL_LINES = 50

export function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/\r?\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

export function tailLines(text: string, count: number = STARTUP_ERROR_TAIL_LINES): string[] {
  const lines = splitLines(text)
  const n = Math.max(0, Math.floor(count))
  return n === 0 ? [] : lines.slice(-n)
}
