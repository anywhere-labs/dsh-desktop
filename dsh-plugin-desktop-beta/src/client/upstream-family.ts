/**
 * Client parts that differ between the DSH releases Next and Beta follow. Like src/upstream-family.ts, this file is a
 * declared difference between the variants (scripts/verify-desktop-variants.mjs); client modules import these names
 * from here so that the rest of the client stays mirrored.
 */

// The official Computer Use bundle of dsh 0.2.2 gets a row on the Computer Use (Next) page. The module lives below
// src/upstream-family/.
export { installOfficialComputerUseStyles, useOfficialComputerUse } from '../upstream-family/official-computer-use-row.tsx'

// The settings shell of dsh 0.2.2 takes section icons from plugins, so Desktop settings shows its display glyph
// without patching the shell. The module lives below src/upstream-family/.
export { registerDesktopSettingsIcon, registerServiceSettingsIcon } from '../upstream-family/desktop-settings-icon.tsx'

// The Client primitives of dsh 0.2.3-alpha.3 draw their icons from the document sprite ui-theme mounts, which the
// Desktop native pages do not run; those pages mount the sprite themselves. The module lives below src/upstream-family/.
export { installPrimitivesIconSprite } from '../upstream-family/primitives-icons.ts'

// dsh 0.3.0 added an optional options parameter to pluginManager.listBundles and the client gateway enforces 1-arg arity.
export function listPluginBundles<T>(
  pluginManager: { listBundles(options?: { readonly names?: readonly string[] }): Promise<T> },
  options: { readonly names?: readonly string[] } = {},
): Promise<T> {
  return pluginManager.listBundles(options)
}
