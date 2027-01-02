import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveWorkspaceDir, runTask } from './run-parallel.mjs'

const CACHE_FORMAT = 'dsh-workspace-build-cache-1'
const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const IGNORED_INPUT_DIRS = new Set(['lib', 'node_modules', 'tests', '.desktop-build', 'dist', '.build', '.git'])

function hashDirectoryFiles(hash, directory, ignoredDirs, ignoredExtensions = []) {
  if (!existsSync(directory)) return 0
  const files = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue
      const fullPath = join(current, entry.name)
      if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name)) walk(fullPath)
      } else if (entry.isFile()) {
        if (ignoredExtensions.some(ext => entry.name.endsWith(ext))) continue
        files.push(fullPath)
      }
    }
  }
  walk(directory)
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const file of files) {
    const rel = relative(directory, file).split(sep).join('/')
    hash.update(`${rel}\0`).update(readFileSync(file)).update('\0')
  }
  return files.length
}

export function workspaceInputDigest(workspaceDir, rootDir = DEFAULT_ROOT) {
  const hash = createHash('sha256')
  hash.update(`${CACHE_FORMAT}\0${process.platform}\0${process.arch}\0${process.versions.node}\0`)
  const lockfile = join(rootDir, 'yarn.lock')
  if (existsSync(lockfile)) {
    hash.update('yarn.lock\0').update(readFileSync(lockfile)).update('\0')
  }
  hashDirectoryFiles(hash, workspaceDir, IGNORED_INPUT_DIRS, ['.tsbuildinfo'])
  return hash.digest('hex')
}

export function workspaceOutputDigest(workspaceDir) {
  const libDir = join(workspaceDir, 'lib')
  const hash = createHash('sha256')
  const count = hashDirectoryFiles(hash, libDir, new Set())
  return count === 0 ? null : hash.digest('hex')
}

export async function buildWorkspaceIfChanged(workspaceName, options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT
  const workspaceDir = options.workspaceDir ?? resolveWorkspaceDir(workspaceName)
  const stampDir = options.stampDir ?? join(rootDir, '.build', 'workspace-stamps')
  const stampPath = join(stampDir, `${basename(workspaceDir)}.json`)
  const env = options.env ?? process.env
  const force = options.force === true || env.DSH_BUILD_NO_CACHE === '1'

  const currentInputs = workspaceInputDigest(workspaceDir, rootDir)
  const currentOutputs = workspaceOutputDigest(workspaceDir)

  if (!force && existsSync(stampPath) && currentOutputs !== null) {
    try {
      const stamp = JSON.parse(readFileSync(stampPath, 'utf8'))
      if (stamp?.inputsSha256 === currentInputs && stamp?.outputsSha256 === currentOutputs) {
        process.stdout.write(`${workspaceName}: build up to date (cached)\n`)
        return { rebuilt: false }
      }
    } catch {
      // Corrupt stamp triggers a clean rebuild below.
    }
  }

  const runBuild = options.runBuild ?? (() => runTask(`yarn workspace ${workspaceName} build`, rootDir))
  await runBuild()

  const finalInputs = workspaceInputDigest(workspaceDir, rootDir)
  const finalOutputs = workspaceOutputDigest(workspaceDir)
  if (finalOutputs !== null) {
    mkdirSync(stampDir, { recursive: true })
    const stage = mkdtempSync(join(stampDir, `.${basename(workspaceDir)}-`))
    const tempFile = join(stage, 'stamp.json')
    try {
      writeFileSync(tempFile, `${JSON.stringify({ inputsSha256: finalInputs, outputsSha256: finalOutputs }, null, 2)}\n`)
      renameSync(tempFile, stampPath)
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  }

  return { rebuilt: true }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [workspaceName] = process.argv.slice(2)
  if (!workspaceName) {
    process.stderr.write('Usage: node scripts/build-workspace-if-changed.mjs <workspace>\n')
    process.exitCode = 1
  } else {
    await buildWorkspaceIfChanged(workspaceName)
  }
}
