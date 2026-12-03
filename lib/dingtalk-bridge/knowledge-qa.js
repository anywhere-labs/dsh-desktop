import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'

const QA_DIRECTORY = '钉钉QA'
const SUMMARY_DIRECTORY = /^(?:钉钉QA|knowledge-qa)$/iu
const UNCERTAIN = 'qa-project-uncertain'
const FAILED = 'qa-save-failed'
const SOURCE_LIMIT = 1024 * 1024
const SOURCE_TYPES = /\.(?:md|markdown|txt|csv|tsv)$/iu
const DISPLAY_PROJECT = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ._-]*$/u
const UNSAFE_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Cf}\p{Cs}]/u
const PRIVATE_TEXT = /-----BEGIN [^-\n]+ PRIVATE KEY-----|\b(?:github_pat_\w+|gh[pousr]_\w+|sk-[\w-]{16,}|AKIA[A-Z\d]{16})\b|\b(?:authorization\s*[:=]\s*bearer\s+|(?:api[-_ ]?key|access[-_ ]?token|client[-_ ]?secret|password)\s*[:=]\s*["']?)[\w/.+=-]{8,}|(?:\b(?:author|chat|conversation|sender|staff|user|union|open)[ _-]?id\b|(?:作者|会话|聊天|发送者|用户)\s*ID)\s*["']?\s*[:=：]|\bcid[\w+/-]{8,}={1,2}|@[0-9]{5,}\b/iu
const ABSOLUTE_PATH = /(?:\b[A-Z]:[\\/]|file:\/|\\\\[^\s]+|(?:^|[\s"'`(<[=:@])~?\/{1,2}[^\s/])/iu
const PRIVATE_NAME = /对话记录导出|聊天记录导出|(?:^|[-_. ])(?:passwords?|credentials?|secrets?|tokens?|keystores?|private[-_ ]?keys?|ssh[-_ ]?keys?)(?:$|[-_. ])/i
const PRIVATE_DIRECTORY = /^(?:node_modules|__pycache__|cache|caches|logs?|dist|build)$/i
const decoder = new TextDecoder('utf-8', { fatal: true })
const sha256 = value => createHash('sha256').update(value).digest('hex')
const compact = value => value.replace(/\s+/gu, ' ').trim()
const fdPath = handle => `/proc/self/fd/${handle.fd}`

function check(condition) {
  if (!condition) throw new Error('Knowledge Q&A validation failed')
}

function safeText(value, limit, required = true, allowLocalPaths = false) {
  check(typeof value === 'string' && value.length <= limit)
  const normalized = value.replace(/\r\n?/gu, '\n').trim().normalize('NFC')
  const inspected = normalized.normalize('NFKC')
  check((!required || normalized.length > 0) && !UNSAFE_CHARS.test(value) &&
    !PRIVATE_TEXT.test(inspected) && (allowLocalPaths || !ABSOLUTE_PATH.test(inspected)))
  return normalized
}

function component(value) {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > 255) return false
  const normalized = value.normalize('NFKC')
  return !normalized.startsWith('.') && normalized.trim() === normalized && !/[\\/:\x00-\x1f]/u.test(normalized) &&
    !UNSAFE_CHARS.test(normalized) && !PRIVATE_NAME.test(normalized) && !PRIVATE_TEXT.test(normalized) &&
    !PRIVATE_DIRECTORY.test(normalized) && !SUMMARY_DIRECTORY.test(normalized)
}

// Node does not expose openat/linkat. Linux's descriptor paths anchor each step to
// the directory we opened, even if a pathname is swapped for a symlink mid-save.
// A platform without these primitives fails closed instead of using unchecked paths.
async function directory(path, expected, callback) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await atPath(handle, expected)
    return await callback(handle)
  } finally {
    await handle.close()
  }
}

async function atPath(handle, expected) {
  check(await realpath(fdPath(handle)) === expected)
}

async function walk(handle, expected, parts, index, callback) {
  if (index === parts.length) return callback(handle, expected)
  await atPath(handle, expected)
  const part = parts[index]
  return directory(`${fdPath(handle)}/${part}`, resolve(expected, part), child =>
    walk(child, resolve(expected, part), parts, index + 1, callback))
}

function sameFile(a, b, publishing) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs &&
    (publishing || a.ctimeNs === b.ctimeNs)
}

async function readFile(parent, expected, name, limit, publishing = false) {
  await atPath(parent, expected)
  const path = `${fdPath(parent)}/${name}`
  const entry = await lstat(path, { bigint: true })
  // During a concurrent publish the final entry may still have its staging link.
  check(entry.isFile() && (publishing || entry.nlink === 1n) && entry.size > 0n && entry.size <= BigInt(limit))
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat({ bigint: true })
    check(info.isFile() && sameFile(entry, info, publishing))
    const bytes = Buffer.alloc(Number(info.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      check(bytesRead > 0)
      offset += bytesRead
    }
    await atPath(handle, resolve(expected, name))
    const ending = await lstat(path, { bigint: true })
    check(ending.isFile() && sameFile(info, ending, publishing) && sameFile(info, await handle.stat({ bigint: true }), publishing))
    return bytes
  } finally {
    await handle.close()
  }
}

async function reference(projectHandle, projectPath, source, parts) {
  const name = parts.at(-1)
  check(SOURCE_TYPES.test(name))
  // Source text is verified but not copied into the generated document.
  const passage = safeText(source.text, 32 * 1024, true, true)
  const section = safeText(source.section ?? '', 500, false)
  const bytes = await walk(projectHandle, projectPath, parts.slice(1, -1), 0,
    (parent, expected) => readFile(parent, expected, name, SOURCE_LIMIT))
  const document = decoder.decode(bytes)
  check(!UNSAFE_CHARS.test(document) && !PRIVATE_TEXT.test(document.normalize('NFKC')))
  // Retrieval may join nearby passages separated by blank lines or heading markup.
  const corpus = compact(document.normalize('NFC'))
  let offset = 0
  for (const paragraph of passage.split(/\n\s*\n/u)) {
    const text = compact(paragraph)
    const start = corpus.indexOf(text, offset)
    check(start >= 0)
    offset = start + text.length
  }
  return JSON.stringify({
    path: parts.join('/'),
    section,
    sourceSha256: sha256(bytes),
    passageSha256: sha256(compact(passage)),
  })
}

// Indented Markdown code blocks render all supplied text literally (no links,
// images, HTML, heading changes, or code execution).
function literal(value) {
  return value.split('\n').map(line => `    ${line}`).join('\n')
}

async function store(parent, expected, name, bytes) {
  await atPath(parent, expected)
  const parentFd = fdPath(parent)
  const stagePath = await mkdtemp(`${parentFd}/.qa-stage-`)
  const stageName = stagePath.slice(parentFd.length + 1)
  const finalPath = `${parentFd}/${name}`
  let exists = false
  try {
    await directory(stagePath, resolve(expected, stageName), async stage => {
      const tempPath = `${fdPath(stage)}/entry`
      const temp = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      try {
        await temp.writeFile(bytes)
        await temp.sync()
        await atPath(temp, resolve(expected, stageName, 'entry'))
        await atPath(parent, expected)
        try {
          await link(tempPath, finalPath)
        } catch (error) {
          if (error.code !== 'EEXIST') throw error
          exists = true
        }
      } finally {
        try { await unlink(tempPath) } finally { await temp.close() }
      }
    })
  } finally {
    await rmdir(stagePath)
  }
  check(bytes.equals(await readFile(parent, expected, name, bytes.length, true)))
  await atPath(parent, expected)
  return exists
}

/** Save only original, cited local evidence; never propagate internal errors or absolute paths. */
export async function saveKnowledgeQa(input) {
  try {
    const { root, question, answer, sources } = input ?? {}
    if (!Array.isArray(sources) || !sources.length) return { status: UNCERTAIN }
    const project = sources[0]?.project
    if (!component(project) || !sources.every(source => source?.project === project)) return { status: UNCERTAIN }
    check(DISPLAY_PROJECT.test(project) && sources.length <= 24)
    const paths = sources.map(source => typeof source.path === 'string' ? source.path.split('/') : [])
    check(paths.every(parts => parts.length >= 2 && parts.length <= 24 && parts.every(component)))
    if (paths.some(parts => parts[0] !== project)) return { status: UNCERTAIN }
    check(typeof root === 'string' && isAbsolute(root) && root !== '/' && resolve(root) === root &&
      process.platform === 'linux' && constants.O_DIRECTORY !== undefined && constants.O_NOFOLLOW !== undefined)
    const prompt = compact(safeText(question, 4096).normalize('NFKC'))
    const reply = safeText(answer, 32 * 1024)
    const name = `qa-${sha256(prompt)}.md`
    const relativePath = `${project}/${QA_DIRECTORY}/${name}`
    return await directory('/', '/', systemRoot => walk(systemRoot, '/', [...root.slice(1).split('/'), project], 0,
      async (projectHandle, projectPath) => {
        const refs = []
        for (let i = 0; i < sources.length; i++) refs.push(await reference(projectHandle, projectPath, sources[i], paths[i]))
        const ordered = [...new Set(refs)].sort()
        const digest = sha256(JSON.stringify([prompt, reply, ordered]))
        const bytes = Buffer.from(`# Knowledge Q&A\n\n## Question\n\n${literal(prompt)}\n\n## Answer\n\n${literal(reply)}\n\n## Sources\n\n${literal(ordered.join('\n'))}\n\nSHA-256: ${digest}\n`)
        await atPath(projectHandle, projectPath)
        const path = `${fdPath(projectHandle)}/${QA_DIRECTORY}`
        try { await mkdir(path, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
        const reused = await directory(path, resolve(projectPath, QA_DIRECTORY),
          handle => store(handle, resolve(projectPath, QA_DIRECTORY), name, bytes))
        return { status: 'saved', relativePath, reused }
      }))
  } catch {
    return { status: FAILED }
  }
}
