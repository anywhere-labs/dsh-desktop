import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, open, rmdir, unlink } from 'node:fs/promises'
import { posix } from 'node:path'

export const CONVERSATION_NOTES_DIRECTORY = '钉钉会话整理'
const MAX_NOTE_BYTES = 32 * 1024
const SHA256_HEX = /^[a-f\d]{64}$/iu
const UNSAFE_CHARACTER = /[\p{Cc}\p{Cf}\p{Cs}]/u

// These are conservative rejection heuristics for shareable summaries, NOT a
// guarantee that a note is free of sensitive information or safe to render.
// Keep the preview inert and require explicit approval of the exact sanitized
// text and destination before calling saveConversationNote.
const PRIVATE_CONTENT = [
  /[/\\⁄∕⧸<>@]|%[a-f\d]{2}|&(?:#|[a-z][a-z\d]+;)/iu,
  /\][ \t]*(?:\(|\[)|^\s*\[[^\]\n]+\]:|^\s*(?:`{3,}|~{3,})/mu,
  /(?:^|[^\p{L}\p{N}_.-])(?:[\p{L}\p{N}][\p{L}\p{N}-]{0,62}[.。｡])+[\p{L}]{2,63}(?![\p{L}\p{N}_-])/iu,
  /\b(?:https?|file|ftp|data|mailto|tel|ssh|javascript|dingtalk)\s*:|\b[a-z][a-z\d+.-]{0,62}:(?=[a-z\d])|\b(?:localhost|(?:\d{1,3}\.){3}\d{1,3})\b|(?:[\da-f]{0,4}:){2,}[\da-f]{0,4}|(?:^|[\s`(])\.(?:env|ssh|git)(?:\b|$)/iu,
  /\b(?:bearer\s+|gh[pousr]_|github_pat_|sk-(?:live_|test_|proj-)?|xox[baprs]-|AKIA|ASIA)[a-z\d_-]{8,}|\b[a-z\d_-]{32,}\b|\beyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+|\bprivate[ _-]+key\b/iu,
  /\b(?:password|passwd|passphrase|secret|(?:api|access|auth|private)[ _-]?key|(?:access|refresh|session|auth|bot)[ _-]?token|token|authorization|cookie|credential|client[ _-]?secret|verification[ _-]?code|otp|pin)\b[\s"'`*]*[:=]|(?:密码|口令|令牌|密钥|验证码|私钥|凭据|工作通知凭证)[\s"'`*]*[:=是为]/iu,
  /\d(?:[ ().+-]*\d){6,}|\d{3}[- ]\d{2}[- ]\d{4}/u,
  /\b(?:full[ _-]?name|real[ _-]?name|first[ _-]?name|last[ _-]?name|sender|recipient|phone|mobile|address|email|contact|employee[ _-]?id|user[ _-]?id|passport|birth(?:day|date)|dob|ssn|bank[ _-]?account)\b[\s"'`*]*[:=]|(?:姓名|真实姓名|身份证(?:号|号码)?|护照(?:号|号码)?|手机号(?:码)?|电话(?:号码)?|联系方式|家庭住址|地址|邮箱|邮件地址|工号|群号|用户编号|生日|银行卡(?:号|号码)?|发件人|发送人|收件人|联系人)[\s"'`*]*[:=是为]/iu,
]

function failure(code, message) {
  return Object.assign(new Error(message), { code })
}

/** Validate Markdown and return canonical text or a non-echoing rejection. */
export function validateConversationNote(markdown) {
  if (typeof markdown !== 'string' || Buffer.byteLength(markdown, 'utf8') > MAX_NOTE_BYTES) {
    return { ok: false, code: 'EINVAL', reason: 'Expected a Markdown note of at most 32 KiB.' }
  }
  const lines = markdown.replace(/\r\n?/gu, '\n')
  const canonical = lines.trimEnd()
  if (!canonical.trimStart() || UNSAFE_CHARACTER.test(lines.replace(/[\t\n]/gu, ''))) {
    return { ok: false, code: 'EINVAL', reason: 'The note is empty or contains unsupported characters.' }
  }
  if (PRIVATE_CONTENT.some(pattern => pattern.test(canonical.normalize('NFKC')))) {
    return { ok: false, code: 'EPRIVATE', reason: 'The note may contain a link, path, credential, private detail, or unsupported markup. Rewrite and review it before saving.' }
  }
  const text = `${canonical}\n`
  if (Buffer.byteLength(text, 'utf8') > MAX_NOTE_BYTES) {
    return { ok: false, code: 'EINVAL', reason: 'Expected a Markdown note of at most 32 KiB.' }
  }
  return { ok: true, markdown: text }
}

/** Canonicalize formatting; reject rather than silently redact flagged content. */
export function sanitizeConversationNote(markdown) {
  const result = validateConversationNote(markdown)
  if (!result.ok) throw failure(result.code, result.reason)
  return result.markdown
}

function rootParts(root) {
  if (typeof root !== 'string' || !root.startsWith('/') || UNSAFE_CHARACTER.test(root)) {
    throw failure('EINVAL', 'Expected an absolute conversation notes root.')
  }
  const names = root.split('/').slice(1)
  if (names.at(-1) === '') names.pop()
  if (names.some(name => !name || name === '.' || name === '..')) {
    throw failure('EINVAL', 'Expected an absolute conversation notes root without dot components.')
  }
  return names
}

function assertProject(project) {
  if (typeof project === 'string' && Buffer.byteLength(project, 'utf8') <= 255) {
    const name = project.normalize('NFKC')
    if (name && name.trim() === name && !name.startsWith('.') && !name.endsWith('.')
      && !UNSAFE_CHARACTER.test(name) && !/[/\\⁄∕⧸:<>"|?*]/u.test(name)) return
  }
  throw failure('EINVAL', 'Expected the name of an existing top-level project.')
}

const fdPath = ({ fd }, name) => `/proc/self/fd/${fd}/${name}`
const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino

async function openDirectory(path, opened) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  const dir = { path, handle }
  opened.push(dir)
  dir.stat = await handle.stat({ bigint: true })
  return dir
}

async function assertStillMapped(dir) {
  const current = await lstat(dir.path, { bigint: true })
  if (!current.isDirectory() || !sameInode(current, dir.stat)) {
    throw failure('EUNSAFEPATH', 'The conversation notes directory changed while saving.')
  }
}

/**
 * Store an already-approved note. Caller owns approval and root configuration.
 * Scope must be a SHA-256 hex conversation identity. A supplied revision is a
 * nonnegative safe integer; otherwise the canonical content names the note.
 * Existing entries (including identical notes) are never replaced.
 *
 * Linux procfs descriptor paths anchor each step to an open directory; no
 * caller path component is followed if it is a symlink. This is not a sandbox
 * against an actor allowed to move the actual project directories or mount
 * filesystems under the configured root. Keep that namespace trusted.
 */
export async function saveConversationNote({ root, project, scope, markdown, revision, reuseIdentical = false } = {}) {
  const names = rootParts(root)
  assertProject(project)
  if (typeof scope !== 'string' || !SHA256_HEX.test(scope) || scope.length !== 64) {
    throw failure('EINVAL', 'Expected a hashed conversation identity (SHA-256 hex).')
  }
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0)) {
    throw failure('EINVAL', 'Expected a nonnegative integer conversation note revision.')
  }
  const text = sanitizeConversationNote(markdown)
  const version = revision === undefined ? createHash('sha256').update(text).digest('hex') : `r${revision}`
  const filename = `${scope.toLowerCase()}-${version}.md`
  const relativePath = posix.join(project, CONVERSATION_NOTES_DIRECTORY, filename)
  if (process.platform !== 'linux' || constants.O_NOFOLLOW === undefined || constants.O_DIRECTORY === undefined) {
    throw failure('ENOTSUP', 'Secure conversation note storage requires Linux with procfs.')
  }

  const opened = []
  let staging
  let stagedPath
  let file
  try {
    let dir = await openDirectory('/', opened)
    // Fail before trying to create anything if procfs is unavailable.
    const procBase = await lstat(fdPath(dir.handle, '.'), { bigint: true }).catch(() => null)
    if (!procBase?.isDirectory() || !sameInode(procBase, dir.stat)) {
      throw failure('ENOTSUP', 'Secure conversation note storage requires Linux with procfs.')
    }
    for (const name of [...names, project]) dir = await openDirectory(fdPath(dir.handle, name), opened)
    const notesPath = fdPath(dir.handle, CONVERSATION_NOTES_DIRECTORY)
    await mkdir(notesPath, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error
    })
    const notes = await openDirectory(notesPath, opened)
    const stagingPath = await mkdtemp(fdPath(notes.handle, '.conversation-note-'))
    staging = await openDirectory(stagingPath, opened)
    if (staging.stat.uid !== BigInt(process.geteuid()) || (staging.stat.mode & 0o077n) !== 0n) {
      throw failure('EUNSAFEPATH', 'Could not obtain a private conversation note staging directory.')
    }
    stagedPath = fdPath(staging.handle, 'note')
    file = await open(stagedPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    await file.writeFile(text, 'utf8')
    await file.sync()
    for (const item of opened) await assertStillMapped(item)
    // Hard-link creation is atomic and refuses any existing destination entry.
    const target = fdPath(notes.handle, filename)
    try {
      await link(stagedPath, target)
    } catch (error) {
      if (error.code !== 'EEXIST' || !reuseIdentical || revision !== undefined) throw error
      let existing
      try {
        existing = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0))
        const info = await existing.stat({ bigint: true })
        if (!info.isFile() || info.nlink !== 1n || info.uid !== BigInt(process.geteuid()) || (info.mode & 0o077n) !== 0n ||
            info.size !== BigInt(Buffer.byteLength(text))) throw error
        const bytes = Buffer.alloc(Buffer.byteLength(text))
        const { bytesRead } = await existing.read(bytes, 0, bytes.length, 0)
        const actual = await lstat(target, { bigint: true })
        if (bytesRead !== bytes.length || !bytes.equals(Buffer.from(text)) || !sameInode(info, actual) || actual.nlink !== 1n) throw error
        for (const item of opened) await assertStillMapped(item)
      } catch { throw error }
      finally { await existing?.close().catch(() => {}) }
      return { filename, relativePath, reused: true }
    }
    return { filename, relativePath }
  } catch (error) {
    // Do not leak absolute paths, temporary names, or caller content via errors.
    if (error.code === 'EEXIST') throw failure('EEXIST', 'This conversation note already exists.')
    if (error.code === 'ENOTSUP') throw failure('ENOTSUP', 'Secure conversation note storage is unavailable on this filesystem.')
    if (['EUNSAFEPATH', 'ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) {
      throw failure('EUNSAFEPATH', 'Expected an existing project and plain conversation notes directories.')
    }
    throw failure('EIO', 'Could not securely save the conversation note.')
  } finally {
    if (file) {
      await file.close().catch(() => {})
      await unlink(stagedPath).catch(() => {})
    }
    if (staging) {
      await assertStillMapped(staging).then(() => rmdir(staging.path)).catch(() => {})
    }
    for (const item of opened.reverse()) await item.handle.close().catch(() => {})
  }
}
