/**
 * Packaging steps that differ between the DSH releases Next and Beta follow. Like src/upstream-family.ts, this file is
 * a declared difference between the variants (scripts/verify-desktop-variants.mjs); scripts import these names from
 * here so that the rest of the scripts stay mirrored.
 */

// rc.2 ships Computer Use in the optional installation catalog; its native app needs a physical path.
export const OFFICE_SKILLS_IN_PACKAGE = true
export const OFFICE_SKILL_UNPACKED: RegExp | undefined = /^node_modules\/@deepseek-ai\/dsh-skill-office\//u
export const LEGACY_AGENT_TEAM_BUNDLE: string | undefined = undefined
/** Official optional bundles outside `package.json` `dsh.optionalBundles` verified by `verify-host.mjs`. */
export const HOST_VERIFY_OPTIONAL_BUNDLES: readonly string[] = ['@deepseek-ai/dsh-client-ui-exec-host']
/** From dsh 0.3.0, `@deepseek-ai/dsh-deepseek-chat-import` is mounted by `dsh-web-app` instead of an optional bundle. */
export const CHAT_IMPORT_IN_WEB_APP = true
/** From dsh 0.3.0-rc.3, `ui-cua` enables official Computer Use by default on macOS and Windows, mounting `cua-provider-registry`. */
export const OFFICIAL_CUA_DEFAULT_ENABLED = process.platform === 'darwin' || process.platform === 'win32'

export { cuaNativeExclusion, prepareCuaNative } from './upstream-family/cua-native.ts'
export { cuaWindowsHelperRoot, cuaWindowsNativeExclusion, prepareCuaWindowsNative, verifyCuaWindowsHelper } from './upstream-family/cua-windows-native.ts'
export { appCastNativeExclusion, appCastWindowsHelperRoot, prepareAppCastWindowsNative, verifyAppCastWindowsHelper } from './upstream-family/app-cast-windows-native.ts'
export {
  cuaAnimationsHelperRoot, cuaAnimationsNativeExclusion, prepareCuaAnimationsNative, verifyCuaAnimationsMacHelper, verifyCuaAnimationsWindowsHelper,
} from './upstream-family/cua-animations-native.ts'
import { cuaWindowsHelperRoot as windowsCuaRoot } from './upstream-family/cua-windows-native.ts'
import { cuaAnimationsHelperRoot as animationsCuaRoot } from './upstream-family/cua-animations-native.ts'

/** Directories below `app.asar.unpacked` holding .NET Computer Use helpers verified outside `verifyWindowsNativeTree`. */
export function cuaWindowsNativeExemptRoots(unpackedRoot: string): readonly string[] {
  return [windowsCuaRoot(unpackedRoot), animationsCuaRoot(unpackedRoot)]
}

// The macOS provider starts the application below its own package; the Windows helper, capture helper and animators start beside the archive.
export const OFFICIAL_CUA_UNPACKED: RegExp | undefined = /^node_modules\/@deepseek-ai\/(?:dsh-cua-(?:macos\/|(?:windows|animations)\/native\/bin\/)|dsh-app-cast\/native\/bin\/)/u

// dsh 0.2.3 syncs the account notification plugin's volatile polling interval into its client boot graph row.
export const ACCOUNT_NOTIFICATIONS_INTERVAL_MARKER = '"notificationPollIntervalMs":'

/**
 * The official Client primitives the Desktop native pages render, as the module that stands in for the package root in
 * their bundle (vite.native-ui.config.ts). From dsh 0.2.3-alpha.3 that root is an empty Host entry and the browser build
 * loads through the official module loader, which the pages do not run, so the bundle compiles these from the
 * package's own sources, stylesheets included. A primitive missing here fails the native build.
 */
export const NATIVE_PRIMITIVES: string | undefined = [
  `export { Button } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Button.tsx'`,
  `export { Modal } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Modal.tsx'`,
  `export { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/src/client/StateDot.tsx'`,
  `export { Switch } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Switch.tsx'`,
  `export { IconChevronRightOutlineRegular, IconSettingsOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/src/client/icons/index.tsx'`,
  `export { ICON_SYMBOLS } from '@deepseek-ai/dsh-client-ui-primitives/src/client/icons/artwork.ts'`,
].join('\n')
