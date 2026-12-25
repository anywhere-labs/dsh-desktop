/** Resolve packaged `meshcall-router` platform packages from their unpacked copy without polluting `process.env`. */
import { createRequire, registerHooks, type ModuleHooks } from 'node:module'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { insideArchive, unpackedPath } from '../asar-archive-policy.ts'
import { runtimeArchivePath } from './office-engine.ts'

/** Environment variable that MeshCall reads before probing PATH or package directories. */
export const MESHCALL_ROUTER_ENV = 'MESHCALL_ROUTER_BINARY'

/** A file inside one of MeshCall's platform router packages (top-level or nested under another dependency). */
const PLATFORM_PACKAGE_FILE = /\/node_modules\/meshcall-router-(?:darwin|win32|linux)-[^/]+\//u

/**
 * Resolve the platform `meshcall-router` executable beside `app.asar` for an archived Desktop installation.
 *
 * `meshcall` locates `meshcall-router-<platform>-<arch>/package.json` via `createRequire` and spawns the binary
 * under its `bin/` directory. Inside `app.asar`, Electron's patched `fs` reports the archived binary as
 * executable, while `child_process.spawn` fails in the OS loader with `ENOTDIR`.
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
 * Keep MeshCall's platform router package loadable from the archive without setting `MESHCALL_ROUTER_BINARY`.
 *
 * Setting global `process.env.MESHCALL_ROUTER_BINARY` leaks DSH's installation path into detached child
 * processes (such as Agents Anywhere Desktop launched by `@agents-anywhere/dsh-agent-bridge`), causing those
 * external processes to execute DSH's `meshcall-router.exe` and lock `$INSTDIR` during Windows updates.
 * Redirecting `meshcall-router-<platform>-<arch>/*` module resolution to `app.asar.unpacked` keeps both
 * Host router spawning and external process isolation intact while preserving explicit user overrides.
 * @param runtimeDir - Prepared or archived runtime directory.
 * @returns Installed resolver for the Host lifetime, or `undefined` for a non-archived runtime.
 */
export function installMeshcallRouterResolution(runtimeDir: string): ModuleHooks | undefined {
  const archivePath = runtimeArchivePath(runtimeDir)
  if (archivePath === undefined) return undefined
  const root = realpathSync(runtimeDir)
  const archive = realpathSync(archivePath)
  const source = pathToFileURL(root).href.replace(/\/+$/u, '') + '/'
  const destination = pathToFileURL(join(`${archive}.unpacked`, relative(archive, root))).href.replace(/\/+$/u, '') + '/'
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context)
      if (!resolved.url.startsWith('file:') || !PLATFORM_PACKAGE_FILE.test(new URL(resolved.url).pathname)) return resolved
      const canonical = pathToFileURL(realpathSync(fileURLToPath(resolved.url))).href
      if (!canonical.startsWith(source)) return resolved
      const targetPath = fileURLToPath(destination + canonical.slice(source.length))
      if (!existsSync(targetPath)) return resolved
      return { ...resolved, url: pathToFileURL(realpathSync(targetPath)).href }
    },
  })
}

/**
 * Set `MESHCALL_ROUTER_BINARY` to the unpacked executable when running from `app.asar`, unless already configured.
 * Kept for explicit scoped callers; the Host uses {@link installMeshcallRouterResolution} instead so child processes
 * never inherit a path inside DSH's installation directory.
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
