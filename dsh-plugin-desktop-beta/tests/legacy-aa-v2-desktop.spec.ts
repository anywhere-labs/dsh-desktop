import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectLegacyAaV2DesktopInstalled } from '../src/legacy-aa-v2-desktop.ts'

const createdDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  createdDirs.push(dir)
  return dir
}

function touchFile(path: string, content = ''): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
  return path
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('detectLegacyAaV2DesktopInstalled', () => {
  it('returns false on a clean machine without any Agents Anywhere desktop installation', () => {
    const home = makeTempDir('aa-v2-clean-')
    const apps = makeTempDir('aa-v2-apps-')
    expect(detectLegacyAaV2DesktopInstalled({ home, platform: 'darwin', env: {}, macAppRoots: [apps] })).toBe(false)
    expect(detectLegacyAaV2DesktopInstalled({ home, platform: 'win32', env: { LOCALAPPDATA: join(home, 'AppData', 'Local') } })).toBe(false)
  })

  it('detects legacy v2 macOS app via Info.plist bundle identifier and ignores v3 macOS app', () => {
    const home = makeTempDir('aa-v2-mac-')
    const apps = makeTempDir('aa-v2-mac-apps-')
    const bundle = join(apps, 'Agents Anywhere.app')
    touchFile(join(bundle, 'Contents', 'Info.plist'), '<plist><dict><key>CFBundleIdentifier</key><string>dev.agentsanywhere.workbench</string></dict></plist>')
    expect(detectLegacyAaV2DesktopInstalled({ home, platform: 'darwin', env: {}, macAppRoots: [apps] })).toBe(true)

    touchFile(join(bundle, 'Contents', 'Info.plist'), '<plist><dict><key>CFBundleIdentifier</key><string>dev.agentsanywhere.desktop.v3</string></dict></plist>')
    expect(detectLegacyAaV2DesktopInstalled({ home, platform: 'darwin', env: {}, macAppRoots: [apps] })).toBe(false)
  })

  it('returns false when v3 Desktop is already installed via desktop-v3.json', () => {
    const home = makeTempDir('aa-v2-has-v3-')
    const apps = makeTempDir('aa-v2-has-v3-apps-')
    const v3Exe = touchFile(join(apps, 'Agents Anywhere.app', 'Contents', 'MacOS', 'Agents Anywhere'), '#!/bin/sh\n')
    touchFile(join(home, '.agents-anywhere', 'desktop-v3.json'), JSON.stringify({
      v: 1,
      appId: 'dev.agentsanywhere.desktop.v3',
      scheme: 'dev.agentsanywhere.desktop.v3',
      version: '3.0.0',
      platform: 'darwin',
      packaged: true,
      appPath: join(apps, 'Agents Anywhere.app'),
      executablePath: v3Exe,
    }))
    // Even if a leftover legacy bundle exists elsewhere, v3 is already installed.
    touchFile(join(apps, 'Agents Anywhere Connector Next.app', 'Contents', 'Info.plist'), '<string>dev.agentsanywhere.connector.next</string>')
    expect(detectLegacyAaV2DesktopInstalled({ home, platform: 'darwin', env: {}, macAppRoots: [apps] })).toBe(false)
  })

  it('detects legacy v2 via connector-runtime.json desktop record when executable exists, and ignores stale deleted paths', () => {
    const home = makeTempDir('aa-v2-record-')
    const apps = makeTempDir('aa-v2-record-apps-')
    const v2App = join(apps, 'Custom Agents Anywhere.app')
    const v2Exe = touchFile(join(v2App, 'Contents', 'MacOS', 'Agents Anywhere'), '#!/bin/sh\n')
    touchFile(join(v2App, 'Contents', 'Resources', 'connector', 'pyproject.toml'), '[project]\nname = "connector"\n')
    touchFile(join(home, '.agents-anywhere', 'connector-runtime.json'), JSON.stringify({
      version: 2,
      connectorIds: [],
      desktop: {
        platform: 'darwin',
        appPath: v2App,
        executablePath: v2Exe,
        launchArgs: [],
        packaged: true,
      },
    }))
    expect(detectLegacyAaV2DesktopInstalled({ home, platform: 'darwin', env: {}, macAppRoots: [] })).toBe(true)

    // Deleting the v2 executable means the user already uninstalled v2.
    rmSync(v2Exe)
    expect(detectLegacyAaV2DesktopInstalled({ home, platform: 'darwin', env: {}, macAppRoots: [] })).toBe(false)
  })

  it('distinguishes Windows v2 (Python pyproject.toml) from Windows v3 (Node package.json) in standard install paths', () => {
    const home = makeTempDir('aa-v2-win-')
    const localAppData = join(home, 'AppData', 'Local')
    const installDir = join(localAppData, 'Programs', 'Agents Anywhere')
    touchFile(join(installDir, 'Agents Anywhere.exe'), 'MZ')
    touchFile(join(installDir, 'resources', 'connector', 'pyproject.toml'), '[project]\nname = "connector"\n')
    expect(detectLegacyAaV2DesktopInstalled({ home, platform: 'win32', env: { LOCALAPPDATA: localAppData } })).toBe(true)

    // Replace Python v2 connector resource with Node v3 connector resource.
    rmSync(join(installDir, 'resources', 'connector', 'pyproject.toml'))
    touchFile(join(installDir, 'resources', 'connector', 'package.json'), '{"name":"@anywhere-labs/aa-connector-v3"}')
    expect(detectLegacyAaV2DesktopInstalled({ home, platform: 'win32', env: { LOCALAPPDATA: localAppData } })).toBe(false)
  })

  it('supports explicit DSH_NEXT_LEGACY_AA_V2_DESKTOP override for QA and preview', () => {
    const home = makeTempDir('aa-v2-override-')
    expect(detectLegacyAaV2DesktopInstalled({ home, platform: 'darwin', env: { DSH_NEXT_LEGACY_AA_V2_DESKTOP: '1' }, macAppRoots: [] })).toBe(true)
    expect(detectLegacyAaV2DesktopInstalled({ home, platform: 'darwin', env: { DSH_NEXT_LEGACY_AA_V2_DESKTOP: '0' }, macAppRoots: [] })).toBe(false)
  })
})
