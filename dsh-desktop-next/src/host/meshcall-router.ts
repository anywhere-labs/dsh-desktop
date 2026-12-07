/** Point MeshCall at the unpacked `meshcall-router` binary when the Host runs from an Electron archive. */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { insideArchive, unpackedPath } from '../asar-archive-policy.ts'

/** Environment variable that MeshCall reads before probing PATH or package directories. */
export const MESHCALL_ROUTER_ENV = 'MESHCALL_ROUTER_BINARY'

/**
 * Resolve the platform `meshcall-router` executable beside `app.asar` for an archived Desktop installation.
 *
 * `meshcall` locates `meshcall-router-<platform>-<arch>/package.json` via `createRequire` and spawns the binary
 * under its `bin/` directory. Inside `app.asar`, Electron's patched `fs` reports the archived binary as
 * executable, while `child_process.spawn` fails in the OS loader with `ENOTDIR` — in both the Host (where
 * `@agents-anywhere/dsh-agent-bridge` starts its local router) and the embedded Connector child process.
 * @param installAnchor - Desktop's `package.json` inside `runtimeDir`.
 * @param platform - Target OS platform.
 * @param arch - Target CPU architecture.
 * @returns Unpacked binary path for an archived installation, or `undefined` outside an archive or when unavailable.
 */
export function archivedMeshcallRouterBinary(
  installAnchor: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  if (!insideArchive(installAnchor)) return undefined
  const routerPackage = `meshcall-router-${platform}-${arch}/package.json`
  const anchorRequire = createRequire(installAnchor)
  let meshcallManifest: string | undefined
  try {
    meshcallManifest = anchorRequire.resolve('meshcall/package.json')
  } catch {
    try {
      const bridgeManifest = anchorRequire.resolve('@agents-anywhere/dsh-agent-bridge/package.json')
      meshcallManifest = createRequire(bridgeManifest).resolve('meshcall/package.json')
    } catch {
      meshcallManifest = undefined
    }
  }
  let routerPkg: string
  try {
    routerPkg = createRequire(meshcallManifest ?? installAnchor).resolve(routerPackage)
  } catch {
    return undefined
  }
  return unpackedPath(join(dirname(routerPkg), 'bin', platform === 'win32' ? 'meshcall-router.exe' : 'meshcall-router'))
}

/**
 * Set `MESHCALL_ROUTER_BINARY` to the unpacked executable when running from `app.asar`, unless already configured.
 * @param runtimeDir - Prepared or archived runtime directory.
 * @param env - Environment object to update (defaults to `process.env`).
 * @param platform - Target OS platform.
 * @param arch - Target CPU architecture.
 * @returns The configured binary path, or `undefined` when left unchanged.
 */
export function configureArchivedMeshcallRouter(
  runtimeDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  if (env[MESHCALL_ROUTER_ENV]?.trim()) return undefined
  const binary = archivedMeshcallRouterBinary(join(runtimeDir, 'package.json'), platform, arch)
  if (binary === undefined) return undefined
  env[MESHCALL_ROUTER_ENV] = binary
  return binary
}
