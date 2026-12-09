/**
 * The typed-label confirmation shared by the deployment review screen, the
 * promotion detail screen, and the approval detail screen (Req 11.4, 11.5,
 * R14.5, R7.7, R25.4). Pure: no React or Next imports, so client components
 * and tests can use it.
 */

/**
 * True only when `typed` is exactly the target label: same bytes, same case,
 * no trimming. An empty typed value or a missing (null or empty) label never
 * matches. The server re-checks the label on start, confirm, and approve.
 */
export function canConfirm(typed: string, targetLabel: string | null): boolean {
  return targetLabel !== null && typed.length > 0 && typed === targetLabel
}
