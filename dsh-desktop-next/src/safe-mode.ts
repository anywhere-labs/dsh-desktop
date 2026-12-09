/** Isolated, fallback-capable Safe Mode directories and Host environment sanitization. */
import { chmodSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanupDisposableTree } from '../../dsh-plugin-desktop/src/disposable-tree.ts'
import { privateDirectory } from './private-files.ts'

const SAFE_ELECTRON_PREFIX = 'dsh-safe-electron-'
const SAFE_RUNTIME_PREFIX = 'dsh-safe-runtime-'

const SAFE_MODE_STRIPPED_ENV = [
  /^DSH_/iu,
  /^(?:NODE_OPTIONS|NODE_PATH|NODE_REPL_EXTERNAL_MODULE|NODE_EXTRA_CA_CERTS|NODE_REDIRECT_WARNINGS|NODE_PENDING_DEPRECATION|NODE_V8_COVERAGE|NODE_DISABLE_COLORS|NODE_ICU_DATA|NODE_TLS_REJECT_UNAUTHORIZED)$/iu,
  /^(?:TS_NODE_|VITEST)/iu,
  /^(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/iu,
]

export interface SafeElectronDataResult {
  readonly directory: string
  readonly fallback: boolean
  readonly warning?: string
}

export interface SafeRuntimeHomeResult {
  readonly directory: string
  readonly warning?: string
}

function createPrivateTempDirectory(prefix: string, tempRoot: () => string): string {
  const base = realpathSync(tempRoot())
  const directory = mkdtempSync(join(base, prefix))
  if (process.platform !== 'win32') chmodSync(directory, 0o700)
  return directory
}

/**
 * Prepare Safe Mode's disposable Electron userData/sessionData directory.
 * Falls back to a fresh private temporary directory when the default location
 * under `normalElectronData` is locked (e.g. Windows EBUSY/EPERM) or unwritable.
 */
export function prepareSafeElectronData(
  normalElectronData: string,
  options: {
    preferFallback?: boolean
    cleanup?: (path: string) => boolean
    mkdirPrivate?: (path: string) => void
    tempRoot?: () => string
  } = {},
): SafeElectronDataResult {
  const primary = join(normalElectronData, 'safe-mode')
  const cleanup = options.cleanup ?? cleanupDisposableTree
  const mkdirPrivate = options.mkdirPrivate ?? privateDirectory
  const tempRoot = options.tempRoot ?? tmpdir

  if (options.preferFallback) {
    return {
      directory: createPrivateTempDirectory(SAFE_ELECTRON_PREFIX, tempRoot),
      fallback: true,
    }
  }

  try {
    cleanup(primary)
    mkdirPrivate(primary)
    return { directory: primary, fallback: false }
  } catch (error) {
    const directory = createPrivateTempDirectory(SAFE_ELECTRON_PREFIX, tempRoot)
    return {
      directory,
      fallback: true,
      warning: `Safe Mode desktop state fell back to ${directory}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Create Safe Mode's disposable DSH runtime home outside the user's data directory
 * so broken user directories, permissions, or ancestor manifests cannot prevent startup.
 * Falls back to `recoveryDir` only if the system temporary directory is unavailable.
 */
export function createSafeRuntimeHome(
  recoveryDir: string,
  options: {
    tempRoot?: () => string
    mkdirPrivate?: (path: string) => void
  } = {},
): SafeRuntimeHomeResult {
  const tempRoot = options.tempRoot ?? tmpdir
  const mkdirPrivate = options.mkdirPrivate ?? privateDirectory

  try {
    return { directory: createPrivateTempDirectory(SAFE_RUNTIME_PREFIX, tempRoot) }
  } catch (error) {
    mkdirPrivate(recoveryDir)
    return {
      directory: mkdtempSync(join(recoveryDir, 'safe-runtime-')),
      warning: `Safe Mode runtime home fell back to ${recoveryDir}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Strip user-supplied environment variables that can hijack, crash, or route
 * the Safe Mode Host through broken proxies or Node preload hooks.
 */
export function safeModeHostEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) continue
    if (SAFE_MODE_STRIPPED_ENV.some(pattern => pattern.test(key))) continue
    filtered[key] = value
  }
  return filtered
}
