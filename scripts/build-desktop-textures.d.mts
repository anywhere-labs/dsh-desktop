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
  },
): Promise<void>
