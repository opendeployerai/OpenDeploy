/**
 * The OpenDeployer version the Desktop_Shell reports (About dialog, error page,
 * Server_Log).
 *
 * Packaged builds: `app.getVersion()` is the Release_Version embedded by
 * electron-builder. Unpackaged (`pnpm desktop:dev`): `app.getVersion()` is
 * Electron's own version, so the root `package.json` version is used instead.
 * `scripts/build-desktop-main.mjs` injects it as `__OPENDEPLOY_VERSION__`.
 */
declare const __OPENDEPLOY_VERSION__: string | undefined

/** Root `package.json` version at build time, or null when not bundled by the desktop build. */
export const BUILD_VERSION: string | null =
  typeof __OPENDEPLOY_VERSION__ === 'string' && __OPENDEPLOY_VERSION__ !== '' ? __OPENDEPLOY_VERSION__ : null

export function openDeployVersion(input: { isPackaged: boolean; appVersion: string; buildVersion?: string | null }): string {
  const buildVersion = input.buildVersion === undefined ? BUILD_VERSION : input.buildVersion
  if (input.isPackaged || buildVersion === null) return input.appVersion
  return buildVersion
}
