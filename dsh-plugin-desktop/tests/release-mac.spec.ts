import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { releaseMac, type MacReleaseOptions } from '../scripts/release-mac.ts'

const DEVELOPER_ID_OUTPUT = `
  1) 0123456789ABCDEF "Developer ID Application: Mengxin Yang (TEAM123456)"
     1 valid identities found
`

interface CommandCall {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
}

function baseOptions(
  env: NodeJS.ProcessEnv,
  calls: CommandCall[],
  identityEnvironments: NodeJS.ProcessEnv[] = [],
  logs: string[] = [],
): MacReleaseOptions {
  return {
    env,
    platform: 'darwin',
    desktopRoot: '/repo/dsh-plugin-desktop',
    outputDir: '/repo/dsh-plugin-desktop/dist/mac-release',
    resetOutput: () => undefined,
    listCodeSigningIdentities: identityEnv => {
      identityEnvironments.push({ ...identityEnv })
      return DEVELOPER_ID_OUTPUT
    },
    run: (command, args, cwd, commandEnv) => {
      calls.push({ command, args: [...args], cwd, env: { ...commandEnv } })
    },
    log: message => logs.push(message),
    prepareRuntime: () => undefined,
  }
}

describe('macOS release command boundary', () => {
  it('runs checks without credentials, then gives credentials only to the DMG builder', () => {
    const calls: CommandCall[] = []
    const identityEnvironments: NodeJS.ProcessEnv[] = []
    const logs: string[] = []
    const resetOutput = vi.fn()
    const prepareRuntime = vi.fn()
    const appPassword = 'notary-password-that-must-not-be-logged'

    releaseMac({
      ...baseOptions({
        PATH: '/usr/bin',
        SAFE_BUILD_VALUE: 'kept',
        APPLE_ID: 'developer@example.test',
        APPLE_APP_SPECIFIC_PASSWORD: appPassword,
        APPLE_TEAM_ID: 'TEAM123456',
      }, calls, identityEnvironments, logs),
      resetOutput,
      prepareRuntime,
    })

    expect(resetOutput).toHaveBeenCalledOnce()
    expect(prepareRuntime).toHaveBeenCalledOnce()
    expect(identityEnvironments).toEqual([{ PATH: '/usr/bin', SAFE_BUILD_VALUE: 'kept' }])
    expect(calls).toHaveLength(5)
    expect(calls[0]).toEqual({
      command: process.execPath,
      args: ['scripts/prepare-agents-anywhere-release.mjs', '--verify-release'],
      cwd: resolve('/repo/dsh-plugin-desktop', '..'),
      env: { PATH: '/usr/bin', SAFE_BUILD_VALUE: 'kept' },
    })
    expect(calls[1]).toEqual({
      command: process.execPath,
      args: ['scripts/prepare-dsh-market.mjs', '--check'],
      cwd: resolve('/repo/dsh-plugin-desktop', '..'),
      env: { PATH: '/usr/bin', SAFE_BUILD_VALUE: 'kept' },
    })
    expect(calls[2]).toEqual({
      command: 'yarn',
      args: ['run', 'check'],
      cwd: resolve('/repo/dsh-plugin-desktop', '..'),
      env: { PATH: '/usr/bin', SAFE_BUILD_VALUE: 'kept' },
    })
    expect(calls[3]).toEqual({
      command: 'yarn',
      args: [
        'exec', 'electron-builder', '--mac', 'dmg', '--universal',
        '--config.forceCodeSigning=true', '--config.mac.notarize=true',
        '--config.npmRebuild=false',
        '--config.directories.output=/repo/dsh-plugin-desktop/dist/mac-release',
      ],
      cwd: '/repo/dsh-plugin-desktop',
      env: {
        PATH: '/usr/bin',
        SAFE_BUILD_VALUE: 'kept',
        APPLE_ID: 'developer@example.test',
        APPLE_APP_SPECIFIC_PASSWORD: appPassword,
        APPLE_TEAM_ID: 'TEAM123456',
        DSH_ELECTRON_BUILDER_TRAVERSAL_ONLY: '1',
      },
    })
    expect(calls[4]).toEqual({
      command: process.execPath,
      args: [
        'scripts/verify-mac-release.ts',
        '/repo/dsh-plugin-desktop/dist/mac-release',
      ],
      cwd: '/repo/dsh-plugin-desktop',
      env: { PATH: '/usr/bin', SAFE_BUILD_VALUE: 'kept' },
    })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('signing via keychain; notarization via apple-id')
    expect(logs[0]).not.toContain(appPassword)
  })

  it('builds one DMG per target into the same output, preparing the runtime of each target first', () => {
    const calls: CommandCall[] = []
    const order: string[] = []
    releaseMac({
      ...baseOptions({
        PATH: '/usr/bin',
        APPLE_ID: 'developer@example.test',
        APPLE_APP_SPECIFIC_PASSWORD: 'notary-password',
        APPLE_TEAM_ID: 'TEAM123456',
      }, calls),
      targets: ['arm64', 'x64', 'universal'],
      prepareRuntime: target => { order.push(`prepare ${target}`) },
      run: (command, args, cwd, commandEnv) => {
        calls.push({ command, args: [...args], cwd, env: { ...commandEnv } })
        if (args.includes('electron-builder')) order.push(`build ${args[4]!}`)
      },
    })

    expect(order).toEqual(['prepare arm64', 'build --arm64', 'prepare x64', 'build --x64', 'prepare universal', 'build --universal'])
    expect(calls).toHaveLength(7)
    for (const build of calls.slice(3, 6)) {
      expect(build.args).toContain('--config.directories.output=/repo/dsh-plugin-desktop/dist/mac-release')
      expect(build.env.APPLE_TEAM_ID).toBe('TEAM123456')
    }
    expect(calls[6]?.args).toEqual(['scripts/verify-mac-release.ts', '/repo/dsh-plugin-desktop/dist/mac-release'])
    expect(calls[6]?.env).toEqual({ PATH: '/usr/bin' })
  })

  it('signs a drill build without notarizing it and tells the verifier so', () => {
    const calls: CommandCall[] = []
    const logs: string[] = []
    releaseMac({ ...baseOptions({ PATH: '/usr/bin' }, calls, [], logs), targets: ['arm64'], notarize: false })

    expect(calls).toHaveLength(5)
    expect(calls[3]?.args).toContain('--config.forceCodeSigning=true')
    expect(calls[3]?.args).toContain('--config.mac.notarize=false')
    expect(calls[4]?.env).toEqual({ PATH: '/usr/bin', DSH_MAC_SKIP_NOTARIZATION: '1' })
    expect(logs[0]).toContain('notarization skipped for a drill build')
  })

  it('never lets a notarized release skip the verifier notarization checks', () => {
    const calls: CommandCall[] = []
    releaseMac(baseOptions({ PATH: '/usr/bin', APPLE_KEYCHAIN_PROFILE: 'dsh-notary', DSH_MAC_SKIP_NOTARIZATION: '1' }, calls))

    expect(calls[3]?.args).toContain('--config.mac.notarize=true')
    expect(calls[4]?.env.DSH_MAC_SKIP_NOTARIZATION).toBeUndefined()
  })

  it('adapts the existing P12 variables only for electron-builder', () => {
    const calls: CommandCall[] = []
    const p12Password = 'p12-password-that-must-not-be-logged'
    const p12 = Buffer.from([0x30, 0x03, 0x02, 0x01, 0x00]).toString('base64')
    const options: MacReleaseOptions = {
      ...baseOptions({
        PATH: '/usr/bin',
        APPLE_API_KEY: '/private/AuthKey.p8',
        APPLE_API_KEY_ID: 'KEY123',
        APPLE_API_ISSUER: 'issuer-id',
        CSC_KEY_PASSWORD: p12Password,
        MAC_CERT_P12_BASE64: p12,
        MACOS_SIGN_IDENTITY: 'Developer ID Application: Mengxin Yang (TEAM123456)',
      }, calls),
      listCodeSigningIdentities: () => {
        throw new Error('P12 signing must not depend on a Keychain identity')
      },
    }

    releaseMac(options)

    expect(calls).toHaveLength(5)
    expect(calls[2]?.env).toEqual({ PATH: '/usr/bin' })
    expect(calls[3]?.env.CSC_LINK).toBe(`data:application/x-pkcs12;base64,${p12}`)
    expect(calls[3]?.env.CSC_NAME).toBe('Mengxin Yang (TEAM123456)')
    expect(calls[3]?.env.CSC_KEY_PASSWORD).toBe(p12Password)
    expect(calls[3]?.env.MAC_CERT_P12_BASE64).toBeUndefined()
    expect(calls[3]?.env.MACOS_SIGN_IDENTITY).toBeUndefined()
    expect(calls[3]?.env.DSH_ELECTRON_BUILDER_TRAVERSAL_ONLY).toBe('1')
    expect(calls[4]?.env).toEqual({ PATH: '/usr/bin' })
  })

  it('rejects development signing before running any command', () => {
    const calls: CommandCall[] = []
    const options = baseOptions({
      APPLE_KEYCHAIN_PROFILE: 'dsh-notary',
      CSC_NAME: 'Apple Development: Developer (TEAM123456)',
    }, calls)

    expect(() => releaseMac(options)).toThrow('Developer ID Application')
    expect(calls).toEqual([])
  })

  it('does not clear output or build when AA freshness verification fails', () => {
    const calls: CommandCall[] = []
    const resetOutput = vi.fn()
    const options: MacReleaseOptions = {
      ...baseOptions({
        APPLE_KEYCHAIN_PROFILE: 'dsh-notary',
      }, calls),
      resetOutput,
      run: (command, args, cwd, commandEnv) => {
        calls.push({ command, args: [...args], cwd, env: { ...commandEnv } })
        throw new Error('AA release check failed')
      },
    }

    expect(() => releaseMac(options)).toThrow('AA release check failed')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.args).toEqual(['scripts/prepare-agents-anywhere-release.mjs', '--verify-release'])
    expect(calls[0]?.cwd).toBe(resolve('/repo/dsh-plugin-desktop', '..'))
    expect(resetOutput).not.toHaveBeenCalled()
  })

  it('runs custom releaseVerifiers for Beta/Next channels instead of the retired Stable AA v2 check', () => {
    const calls: CommandCall[] = []
    releaseMac({
      ...baseOptions({
        PATH: '/usr/bin',
        APPLE_KEYCHAIN_PROFILE: 'dsh-notary',
      }, calls),
      desktopRoot: '/repo/dsh-desktop-next',
      outputDir: '/repo/dsh-desktop-next/dist/mac-release',
      targets: ['arm64'],
      releaseVerifiers: [
        'scripts/prepare-dsh-organize-release.mjs',
        'scripts/prepare-dsh-tokens-anywhere-release.mjs',
      ],
    })

    expect(calls).toHaveLength(6)
    expect(calls[0]?.args).toEqual(['scripts/prepare-dsh-organize-release.mjs', '--verify-release'])
    expect(calls[1]?.args).toEqual(['scripts/prepare-dsh-tokens-anywhere-release.mjs', '--verify-release'])
    expect(calls[2]?.args).toEqual(['scripts/prepare-dsh-market.mjs', '--check'])
    expect(calls[3]?.args).toEqual(['run', 'check'])
    expect(calls.some(call => call.args.includes('scripts/prepare-agents-anywhere-release.mjs'))).toBe(false)
  })
})
