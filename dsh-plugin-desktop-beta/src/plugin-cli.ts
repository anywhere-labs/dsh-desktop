/** Headless adapter to the same official operation used by `dsh plugin`. */
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import type { ProfilePnpmInvocation } from '@deepseek-ai/dsh-app-boot'
import { runPluginCommand } from '@deepseek-ai/dsh-plugin-manager/operations'
import { bundledPnpmEntry, bundledPnpmInvocation } from './bundled-pnpm.ts'
import { NEXT_PACKAGE, NextProfiles, profileName } from './profiles.ts'
import { cleanupPnpmTempDirs } from './pending-plugin-ops.ts'
import { withDesktopPnpmPolicy } from './pnpm-policy.ts'
import {
  inspectProfileModulesStore,
  isOnlineMutatingPluginCommand,
  migrateProfilePnpmStoreSafely,
  queryBundledPnpmStorePath,
  recoverInterruptedStoreMigration,
} from './pnpm-store-state.ts'

export interface DesktopPluginCliOptions {
  readonly profile: string
  readonly home: string
  readonly argv: readonly string[]
  readonly cwd?: string
  readonly installAnchor?: string
  readonly pnpm?: ProfilePnpmInvocation
  readonly onOutput?: (text: string, stream: 'stdout' | 'stderr') => void
  readonly runCommand?: typeof runPluginCommand
}

export async function runDesktopPluginCli(options: DesktopPluginCliOptions): Promise<number> {
  const name = profileName(options.profile)
  const dir = new NextProfiles(options.home).directory(name)
  const installAnchor = options.installAnchor ?? NEXT_PACKAGE
  const cwd = options.cwd ?? process.cwd()
  const onOutput = options.onOutput ?? ((text, stream) => { process[stream].write(text) })
  const runCommand = options.runCommand ?? runPluginCommand
  const pnpm = options.pnpm ?? bundledPnpmInvocation(dirname(installAnchor))
  const mutatingOnline = isOnlineMutatingPluginCommand(options.argv)
  const lockTarget = join(dir, 'package.json')
  const logStore = (message: string): void => {
    onOutput(`dsh-plugin-desktop-beta: ${message}\n`, 'stderr')
  }

  // Pre-flight fast offline check: recover interrupted backups and migrate visibly mismatched
  // `.modules.yaml` store generations (e.g. legacy pnpm 10 `store/v10` or moved `virtualStoreDir`)
  // before `runPluginCommand` invokes pnpm.
  if (mutatingOnline && existsSync(lockTarget)) {
    await withFileLock(lockTarget, async () => {
      const recovered = recoverInterruptedStoreMigration(dir)
      if (recovered.restoredBackup !== undefined) {
        logStore(`restored interrupted pnpm store migration backup (${recovered.restoredBackup})`)
      }
      const migrated = migrateProfilePnpmStoreSafely(dir, pnpm, { log: logStore })
      if (!migrated.ok && migrated.detail !== undefined) {
        logStore(migrated.detail)
      }
    }, { waitMs: 120_000 })
  }

  const execute = () => runCommand({
    profile: name,
    home: options.home,
    dir,
    installAnchor,
    cwd,
  }, withDesktopPnpmPolicy(options.argv), {
    execution: 'cli',
    command: pnpm.command,
    // `withDesktopPnpmPolicy(options.argv)` already supplies the policy flag once; strip duplicates from prefix args.
    args: options.pnpm === undefined ? ['--expose-internals', bundledPnpmEntry(installAnchor)] : [...pnpm.args],
    env: pnpm.env,
    outputBytes: 16384,
    lockWaitMs: 120000,
    onOutput,
  })

  let result = await execute()

  // Reactive fallback for subtle same-major store-dir drift (e.g. user changed `store-dir` in
  // `.npmrc` from `.../store/v11` to `.../store/v10/v11`): query `pnpm store path` only on failure.
  if (result.exitCode !== 0 && mutatingOnline && existsSync(join(dir, 'node_modules', '.modules.yaml'))) {
    const expectedStoreDir = queryBundledPnpmStorePath(dir, pnpm)
    if (expectedStoreDir !== undefined && inspectProfileModulesStore(dir, { expectedStoreDir }).status === 'mismatched') {
      let healed = false
      await withFileLock(lockTarget, async () => {
        const migrated = migrateProfilePnpmStoreSafely(dir, pnpm, { expectedStoreDir, log: logStore })
        healed = migrated.ok && migrated.migrated
        if (!migrated.ok && migrated.detail !== undefined) logStore(migrated.detail)
      }, { waitMs: 120_000 })
      if (healed) {
        result = await execute()
      }
    }
  }

  if (result.exitCode !== 0 && mutatingOnline) {
    const cleaned = cleanupPnpmTempDirs(dir)
    if (cleaned.length > 0) {
      logStore(`cleaned ${String(cleaned.length)} leftover pnpm staging director${cleaned.length === 1 ? 'y' : 'ies'} after failed plugin operation`)
      if (process.platform === 'win32') {
        logStore('a running DSH Host process may have locked a native module (.node) or watched directory; fully quit or restart DSH Desktop and retry')
      }
    }
  }

  return result.exitCode
}

async function main(): Promise<void> {
  const name = profileName(process.argv[2])
  const home = process.env.DSH_HOME
  if (!home) throw new Error('Next plugin operations require their owning home')
  process.exitCode = await runDesktopPluginCli({
    profile: name,
    home,
    argv: process.argv.slice(3),
  })
}

function canonicalFile(path: string): string {
  try { return realpathSync(path) } catch { return resolve(path) }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1]
  return entry !== undefined && canonicalFile(entry) === canonicalFile(fileURLToPath(import.meta.url))
}

if (isDirectExecution()) {
  void main().catch((cause: unknown) => {
    process.stderr.write(`Next plugin operation failed: ${cause instanceof Error ? cause.message : String(cause)}\n`)
    process.exitCode = 1
  })
}
