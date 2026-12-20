/**
 * Read-only detection of a locally installed legacy Agents Anywhere v2 Desktop client
 * (`desktop-workbench` / `desktop-next`), strictly distinguishing it from Agents Anywhere v3 Desktop.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

const V3_APP_IDS = new Set([
  'dev.agentsanywhere.desktop.v3',
  'dev.agentsanywhere.desktop.v3.alpha',
])
const V2_PLIST_MARKERS = [
  'dev.agentsanywhere.workbench',
  'dev.agentsanywhere.connector.next',
  'agents-anywhere-desktop',
] as const

export interface LegacyAaV2DesktopOptions {
  readonly home?: string
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  /** Override standard macOS `.app` roots for deterministic unit testing. */
  readonly macAppRoots?: readonly string[]
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile() } catch { return false }
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}

function readJsonObject(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, ''))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function isV3Declared(record: Record<string, unknown>): boolean {
  for (const field of [record.appId, record.scheme]) {
    if (typeof field === 'string' && V3_APP_IDS.has(field)) return true
  }
  if (typeof record.version === 'string' && /^3\./u.test(record.version.trim())) return true
  return false
}

function macAppBundleFromRecord(executablePath: string, appPath: unknown): string | undefined {
  if (typeof appPath === 'string' && isAbsolute(appPath) && appPath.endsWith('.app')) return appPath
  const normalized = executablePath.replaceAll('\\', '/')
  const match = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/u.exec(normalized)
  return match?.[1]
}

/** Classify a macOS `.app` bundle as `'v3'`, `'v2'`, or `'unknown'` without running any subprocesses. */
function classifyMacBundle(bundlePath: string): 'v3' | 'v2' | 'unknown' {
  if (!isDirectory(bundlePath)) return 'unknown'
  try {
    const plist = readFileSync(join(bundlePath, 'Contents', 'Info.plist'), 'utf8')
    if (/dev\.agentsanywhere\.desktop\.v3(?:\.alpha)?/u.test(plist)) return 'v3'
    if (V2_PLIST_MARKERS.some(marker => plist.includes(marker))) return 'v2'
  } catch { /* Binary or missing Info.plist; fall through to resource-layout check. */ }
  // Legacy v2 bundles ship the Python connector (`pyproject.toml`), while v3 ships Node (`package.json` only).
  if (isFile(join(bundlePath, 'Contents', 'Resources', 'connector', 'pyproject.toml'))) return 'v2'
  if (isFile(join(bundlePath, 'Contents', 'Resources', 'connector', 'package.json'))) return 'v3'
  return 'unknown'
}

/** Classify a packaged Windows/Linux install directory by its connector resource layout. */
function classifyInstallDirectory(dirPath: string): 'v3' | 'v2' | 'unknown' {
  if (!isDirectory(dirPath)) return 'unknown'
  if (isFile(join(dirPath, 'resources', 'connector', 'pyproject.toml'))) return 'v2'
  if (isFile(join(dirPath, 'resources', 'connector', 'package.json'))) return 'v3'
  return 'unknown'
}

function hasInstalledV3Desktop(home: string, platform: NodeJS.Platform): boolean {
  const v3Record = readJsonObject(join(home, '.agents-anywhere', 'desktop-v3.json'))
  if (v3Record && v3Record.v === 1 && typeof v3Record.executablePath === 'string'
    && isAbsolute(v3Record.executablePath) && isFile(v3Record.executablePath)) {
    return true
  }

  const runtime = readJsonObject(join(home, '.agents-anywhere', 'connector-runtime.json'))
  const desktop = runtime?.desktop
  if (desktop && typeof desktop === 'object' && !Array.isArray(desktop)) {
    const record = desktop as Record<string, unknown>
    if (typeof record.executablePath === 'string' && isAbsolute(record.executablePath)
      && isFile(record.executablePath)) {
      if (isV3Declared(record)) return true
      if (platform === 'darwin') {
        const bundle = macAppBundleFromRecord(record.executablePath, record.appPath)
        if (bundle && classifyMacBundle(bundle) === 'v3') return true
      } else {
        const dir = typeof record.appPath === 'string' && isAbsolute(record.appPath)
          ? record.appPath
          : dirname(record.executablePath)
        if (classifyInstallDirectory(dir) === 'v3') return true
      }
    }
  }
  return false
}

function isLegacyV2DesktopRecord(record: Record<string, unknown>, platform: NodeJS.Platform): boolean {
  if (isV3Declared(record)) return false
  if (typeof record.executablePath !== 'string' || !isAbsolute(record.executablePath)) return false
  if (!isFile(record.executablePath)) return false

  if (platform === 'darwin') {
    const bundle = macAppBundleFromRecord(record.executablePath, record.appPath)
    if (bundle) {
      const kind = classifyMacBundle(bundle)
      if (kind === 'v3') return false
      if (kind === 'v2') return true
    }
  } else {
    const dir = typeof record.appPath === 'string' && isAbsolute(record.appPath)
      ? record.appPath
      : dirname(record.executablePath)
    const kind = classifyInstallDirectory(dir)
    if (kind === 'v3') return false
    if (kind === 'v2') return true
  }

  // Non-v3 packaged record whose executable still exists on disk (e.g., Linux AppImage or v2 dev install).
  return record.packaged !== false || /desktop-workbench|desktop-next/iu.test(record.executablePath)
}

function hasLegacyV2StandardInstall(
  home: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  macAppRoots?: readonly string[],
): boolean {
  if (platform === 'darwin') {
    const roots = macAppRoots ?? ['/Applications', join(home, 'Applications')]
    const names = ['Agents Anywhere.app', 'Agents Anywhere Connector Next.app']
    for (const root of roots) {
      for (const name of names) {
        if (classifyMacBundle(join(root, name)) === 'v2') return true
      }
    }
    return false
  }

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    const programFiles = env.ProgramFiles?.trim()
    const candidates: Array<{ dir: string; exe: string }> = [
      { dir: join(localAppData, 'Programs', 'Agents Anywhere'), exe: 'Agents Anywhere.exe' },
      { dir: join(localAppData, 'Programs', 'Agents Anywhere Connector Next'), exe: 'Agents Anywhere Connector Next.exe' },
    ]
    if (programFiles) {
      candidates.push(
        { dir: join(programFiles, 'Agents Anywhere'), exe: 'Agents Anywhere.exe' },
        { dir: join(programFiles, 'Agents Anywhere Connector Next'), exe: 'Agents Anywhere Connector Next.exe' },
      )
    }
    for (const candidate of candidates) {
      if (isFile(join(candidate.dir, candidate.exe)) && classifyInstallDirectory(candidate.dir) === 'v2') {
        return true
      }
    }
    return false
  }

  if (platform === 'linux') {
    const optDir = '/opt/Agents Anywhere'
    if (existsSync(optDir) && classifyInstallDirectory(optDir) === 'v2') return true
  }

  return false
}

/**
 * Returns true when a legacy Agents Anywhere v2 Desktop client is installed locally and
 * Agents Anywhere v3 Desktop is not yet installed.
 */
export function detectLegacyAaV2DesktopInstalled(options?: LegacyAaV2DesktopOptions): boolean {
  const env = options?.env ?? process.env
  const override = env.DSH_NEXT_LEGACY_AA_V2_DESKTOP?.trim().toLowerCase()
  if (override === '1' || override === 'true') return true
  if (override === '0' || override === 'false') return false
  if (env.VITEST && options?.home === undefined) return false

  const home = options?.home ? resolve(options.home) : homedir()
  const platform = options?.platform ?? process.platform

  if (hasInstalledV3Desktop(home, platform)) return false

  const runtime = readJsonObject(join(home, '.agents-anywhere', 'connector-runtime.json'))
  const legacyMachine = readJsonObject(join(home, '.agentsanywhere', 'machine.json'))
  const legacyInstall = readJsonObject(join(home, '.agentsanywhere', 'desktop', 'install.json'))
  const records = [runtime?.desktop, legacyMachine?.desktop, legacyInstall]
  for (const entry of records) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)
      && isLegacyV2DesktopRecord(entry as Record<string, unknown>, platform)) {
      return true
    }
  }

  return hasLegacyV2StandardInstall(home, platform, env, options?.macAppRoots)
}
