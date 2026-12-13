/**
 * Command line length checks for Salesforce CLI calls.
 *
 * Windows `CreateProcess` accepts at most 32,767 characters for the whole command line, and POSIX
 * systems cap arguments at `ARG_MAX`. The gateway measures a command before spawning it and falls
 * back to a manifest when it would not fit.
 */

/** Safe upper bound for the whole command line, leaving room under each OS limit. */
export const COMMAND_LINE_BUDGET: Record<'win32' | 'other', number> = { win32: 24_000, other: 200_000 }

/** Length of the command line `spawn` will build: each part plus quotes and a separator. */
export function commandLineLength(parts: readonly string[]): number {
  let length = 0
  for (const part of parts) length += part.length + 3
  return length
}

/** True when `parts` fit the Command_Line_Budget of `platform`. */
export function fitsCommandLine(parts: readonly string[], platform: NodeJS.Platform): boolean {
  const budget = platform === 'win32' ? COMMAND_LINE_BUDGET.win32 : COMMAND_LINE_BUDGET.other
  return commandLineLength(parts) <= budget
}
