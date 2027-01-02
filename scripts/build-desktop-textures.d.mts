export function parseBuildDesktopTexturesArgs(
  argv: readonly string[],
  defaultArch?: string,
): { readonly archs: readonly string[]; readonly optional: boolean }

export function windowsVcToolsComponent(arch: string): string

export function isMissingToolchainError(error: unknown, platform?: NodeJS.Platform): boolean

export function buildDesktopTextures(
  desktopRoot: string,
  archs: readonly string[],
  options?: {
    readonly platform?: NodeJS.Platform
    readonly upstream?: string
    readonly cacheDir?: string
    readonly useCache?: boolean
    readonly toolchainId?: string
    readonly env?: NodeJS.ProcessEnv
    readonly optional?: boolean
    readonly warn?: (message: string) => void
  },
): Promise<void>
