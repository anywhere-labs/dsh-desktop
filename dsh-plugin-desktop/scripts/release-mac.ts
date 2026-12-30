/** Build signed and notarized macOS DMGs from validated release credentials. */

import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  adaptMacReleaseEnvironment,
  assertMacReleaseReady,
  withoutMacReleaseSecrets,
} from './release-preflight.ts'
import { prepareInstalledMacUniversalRuntime, type MacSmokeArchitecture } from './mac-universal.ts'
import { prepareFsExtForElectron } from './prepare-fs-ext.ts'
import { electronBuilderEnvironment } from './electron-builder-environment.ts'
import { desktopRuntimeTargets, prepareDesktopInterpreters, primaryRuntimeDirectory, verifyPreparedDesktopRuntime } from './prepare-runtime.ts'
import { signMacRuntime, withMacSigningIdentity } from './sign-runtime.ts'

/** Application one release DMG holds: one CPU's, or the universal application carrying both. */
export type MacReleaseTarget = MacSmokeArchitecture

/** Injectable release boundary used by focused tests. */
export interface MacReleaseOptions {
  /** Environment containing the selected signing and notarization credentials. */
  readonly env: NodeJS.ProcessEnv
  /** Platform executing the release. */
  readonly platform: NodeJS.Platform
  /** Desktop package root containing package.json. */
  readonly desktopRoot: string
  /** Dedicated signed-release output directory, isolated from historical artifacts. */
  readonly outputDir: string
  /** Remove only the dedicated generated release output before packaging. */
  readonly resetOutput: () => void
  /** Read code-signing identities with a credential-free environment. */
  readonly listCodeSigningIdentities: (env: NodeJS.ProcessEnv) => string
  /** Execute one release command. */
  readonly run: (
    command: string,
    args: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) => void
  /** Report non-secret release progress. */
  readonly log: (message: string) => void
  /** DMGs to build into the output directory, in order; one universal DMG when omitted. */
  readonly targets?: readonly MacReleaseTarget[]
  /** Validate and prepare the runtime trees the next DMG packages. */
  readonly prepareRuntime: (target: MacReleaseTarget) => void
  /**
   * Notarize the DMGs. Only a drill build passes false: it is signed for the in-app updater, which checks the signing
   * team, and Gatekeeper refuses it when it is opened from a download. Defaults to true.
   */
  readonly notarize?: boolean
  /**
   * Repository-relative release verifier scripts invoked with `--verify-release` before packaging.
   * Defaults to the retired Stable v2 AA verifier; Beta and Next pass their bundled v3 plugin verifiers.
   */
  readonly releaseVerifiers?: readonly string[]
}

function listCodeSigningIdentities(env: NodeJS.ProcessEnv): string {
  const result = spawnSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
    encoding: 'utf8',
    env,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`security find-identity exited with ${String(result.status)}`)
  }
  return result.stdout
}

function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): void {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with ${String(result.status)}`)
  }
}

function defaultReleaseOptions(): MacReleaseOptions {
  const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const outputDir = resolve(desktopRoot, 'dist', 'mac-release')
  return {
    env: process.env,
    platform: process.platform,
    desktopRoot,
    outputDir,
    resetOutput: () => rmSync(outputDir, { recursive: true, force: true }),
    listCodeSigningIdentities,
    run,
    log: message => console.log(message),
    prepareRuntime: () => {
      prepareFsExtForElectron({ platform: 'darwin', arch: 'arm64', desktopRoot })
      prepareFsExtForElectron({ platform: 'darwin', arch: 'x64', desktopRoot })
      prepareInstalledMacUniversalRuntime(desktopRoot)
      verifyPreparedDesktopRuntime(desktopRoot, 'darwin')
    },
  }
}

/**
 * Build the macOS artifact while exposing release secrets only to Electron Builder.
 * @param options - Injectable process and command boundaries.
 */
export function releaseMac(options: MacReleaseOptions = defaultReleaseOptions()): void {
  const notarize = options.notarize !== false
  const releaseEnvironment = adaptMacReleaseEnvironment(options.env)
  const buildEnvironment = withoutMacReleaseSecrets(releaseEnvironment)
  const result = assertMacReleaseReady({
    env: releaseEnvironment,
    platform: options.platform,
    notarize,
    listCodeSigningIdentities: () => options.listCodeSigningIdentities(buildEnvironment),
  })
  options.log(
    `macOS release preflight passed: ${result.identity}; signing via ${result.signing}; ${result.notarization === 'skipped'
      ? 'notarization skipped for a drill build' : `notarization via ${result.notarization}`}`,
  )

  // The workspace check includes the package build and repository-layout gate. Signing
  // material is withheld from every build, test, Loader smoke, and layout subprocess.
  for (const verifier of options.releaseVerifiers ?? ['scripts/prepare-agents-anywhere-release.mjs']) {
    options.run(
      process.execPath,
      [verifier, '--verify-release'],
      resolve(options.desktopRoot, '..'),
      buildEnvironment,
    )
  }
  options.run(process.execPath, ['scripts/prepare-dsh-market.mjs', '--check'], resolve(options.desktopRoot, '..'), buildEnvironment)
  options.run('yarn', ['run', 'check'], resolve(options.desktopRoot, '..'), buildEnvironment)
  options.resetOutput()
  for (const target of options.targets ?? ['universal']) {
    options.prepareRuntime(target)
    options.run('yarn', [
      'exec', 'electron-builder', '--mac', 'dmg', `--${target}`,
      '--config.forceCodeSigning=true', `--config.mac.notarize=${String(notarize)}`,
      '--config.npmRebuild=false',
      `--config.directories.output=${options.outputDir}`,
    ], options.desktopRoot, electronBuilderEnvironment(releaseEnvironment))
  }
  // The verifier leaves out the Gatekeeper and stapler checks only for a DMG built without notarization.
  const verifyEnvironment = { ...buildEnvironment }
  if (notarize) delete verifyEnvironment.DSH_MAC_SKIP_NOTARIZATION
  else verifyEnvironment.DSH_MAC_SKIP_NOTARIZATION = '1'
  options.run(
    process.execPath,
    ['scripts/verify-mac-release.ts', options.outputDir],
    options.desktopRoot,
    verifyEnvironment,
  )
}

const invokedPath = process.argv[1]
if (invokedPath !== undefined && resolve(invokedPath) === fileURLToPath(import.meta.url)) {
  try {
    const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    // The preflight the release flow repeats; the payload signatures must carry the identity it selects.
    const releaseEnvironment = adaptMacReleaseEnvironment(process.env)
    const ready = assertMacReleaseReady({
      env: releaseEnvironment,
      platform: process.platform,
      listCodeSigningIdentities: () => listCodeSigningIdentities(withoutMacReleaseSecrets(releaseEnvironment)),
    })
    const appId = (JSON.parse(readFileSync(resolve(desktopRoot, 'package.json'), 'utf8')) as { build: { appId: string } }).build.appId
    // Like upstream Desktop, every Mach-O payload file is signed before electron-builder runs; osx-sign would leave the Python extension modules unsigned.
    await prepareDesktopInterpreters({
      desktopRoot,
      sign: runtimeRoot => withMacSigningIdentity(releaseEnvironment, ready.identity, async (signer) => {
        for (const { arch } of desktopRuntimeTargets('darwin')) {
          const signed = await signMacRuntime(primaryRuntimeDirectory(runtimeRoot, arch), appId, signer, arch)
          console.log(`Signed ${String(signed)} native files of the ${arch} primary runtime as ${ready.identity}`)
        }
      }),
    })
    releaseMac()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
