/** Exercise the installed Windows ACL write grant in Beta and Next: O(1) root checks, decoupled non-blocking backfill, and backfill behavior (#1627). */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const PACKAGE = '@deepseek-ai/dsh-sandbox-windows-acl'

function packageEntry(workspace) {
  try {
    return createRequire(resolve(workspace, 'package.json')).resolve(PACKAGE)
  } catch (error) {
    // check:layout also runs in CI jobs that do not install runtime dependencies.
    if (error?.code === 'MODULE_NOT_FOUND' && String(error.message).includes(`'${PACKAGE}'`)) return undefined
    throw error
  }
}

function makeSid(koffi, subAuthority) {
  const sid = koffi.alloc('uint8', 12)
  koffi.encode(sid, 0, 'uint8', 1) // Revision
  koffi.encode(sid, 1, 'uint8', 1) // SubAuthorityCount
  koffi.encode(sid, 7, 'uint8', 1) // IdentifierAuthority
  koffi.encode(sid, 8, 'uint32', subAuthority)
  return sid
}

function buildAcl(koffi, entries) {
  const aceSize = 20 // 8-byte header+mask + 12-byte SID
  const totalSize = 8 + entries.length * aceSize
  const acl = koffi.alloc('uint8', totalSize)
  koffi.encode(acl, 0, 'uint8', 2) // AclRevision
  koffi.encode(acl, 2, 'uint16', totalSize) // AclSize
  koffi.encode(acl, 4, 'uint16', entries.length) // AceCount
  let offset = 8
  for (const { type, flags, mask, subAuthority } of entries) {
    koffi.encode(acl, offset, 'uint8', type)
    koffi.encode(acl, offset + 1, 'uint8', flags)
    koffi.encode(acl, offset + 2, 'uint16', aceSize)
    koffi.encode(acl, offset + 4, 'uint32', mask)
    koffi.encode(acl, offset + 8, 'uint8', 1)
    koffi.encode(acl, offset + 9, 'uint8', 1)
    koffi.encode(acl, offset + 15, 'uint8', 1)
    koffi.encode(acl, offset + 16, 'uint32', subAuthority)
    offset += aceSize
  }
  return acl
}

/**
 * Bindings for a grant whose Win32 calls all succeed. A path in `labeled` reads back one
 * mandatory label ACE; every other path reads as unlabeled.
 */
function bindings(koffi, root, temp, labeled, treeSet, options = {}) {
  const writeSid = makeSid(koffi, 1001)
  const lowLabelSid = makeSid(koffi, 4096)
  const worldSid = makeSid(koffi, 1)
  const labelAcl = buildAcl(koffi, [{ type: 0x11, flags: 0x3, mask: 0x1, subAuthority: 4096 }])
  const inspected = []
  let lockCalls = 0
  const created = {
    convertStringSidToSidW: (_text, slot) => { koffi.encode(slot, 'void *', writeSid); return 1 },
    createWellKnownSid: (type, _domain, target) => {
      const src = type === 66 ? lowLabelSid : worldSid
      const bytes = koffi.decode(src, 'uint8', 12)
      koffi.encode(target, 'uint8', bytes, 12)
      return 1
    },
    isValidSid: () => 1,
    getLengthSid: () => 12,
    localAlloc: (_flags, length) => koffi.alloc('uint8', length),
    localFree: () => null,
    initializeAcl: () => 1,
    addMandatoryAce: () => 1,
    getTempPathW: (_length, buffer) => buffer.write(`${temp}${sep}`, 'utf16le') / 2,
    createFileW: () => 1n,
    lockFileEx: () => { lockCalls += 1; return 1 },
    unlockFileEx: () => 1,
    closeHandle: () => 1,
    getNamedSecurityInfoW: (path, _type, _info, _owner, _group, dacl, sacl, descriptor) => {
      if (path !== root) inspected.push(path)
      koffi.encode(dacl, 'void *', path === root && options.rootDacl !== undefined ? options.rootDacl : null)
      koffi.encode(sacl, 'void *', labeled.has(path) ? labelAcl : null)
      koffi.encode(descriptor, 'void *', null)
      return 0
    },
    setEntriesInAclW: (_count, _entries, _old, slot) => { koffi.encode(slot, 'void *', koffi.alloc('uint8', 8)); return 0 },
    setNamedSecurityInfoW: () => 0,
    treeSetNamedSecurityInfoW: treeSet,
  }
  const api = new Proxy(created, { get: (target, name) => target[name] ?? (() => { throw new Error(`Win32 call ${String(name)}`) }) })
  return { api, inspected, labelAcl, getLockCalls: () => lockCalls }
}

// Carry the decoupled backfillLabels and hasExactGrant hunks of patches/dsh-sandbox-windows-acl@<version>.patch to every new runtime.
for (const workspace of ['dsh-plugin-desktop-beta', 'dsh-desktop-next']) {
  const entry = packageEntry(workspace)
  test(`${workspace}: AclWriteGrant separates O(1) root grant/check from non-locking backfillLabels (#1627)`, {
    skip: entry === undefined && 'runtime dependencies are not installed; run corepack yarn install',
  }, async () => {
    const { AclWriteGrant, workspaceWriteSid } = await import(pathToFileURL(entry).href)
    const koffi = createRequire(resolve(workspace, 'package.json'))('koffi')
    const base = mkdtempSync(join(tmpdir(), 'dsh-acl-backfill-'))
    try {
      const root = join(base, 'workspace')
      const path = name => join(root, ...name.split('/'))
      for (const directory of ['labeled/deep-labeled', 'labeled/deep-unlabeled/deeper']) mkdirSync(path(directory), { recursive: true })
      for (const file of ['top.txt', 'labeled/inner.txt']) writeFileSync(path(file), '')
      symlinkSync(base, path('link'))

      const walks = []
      const backfillFor = (labels, workspace = root, treeSet = (...args) => { walks.push(args); return 0 }) => {
        const ctx = bindings(koffi, workspace, base, new Set(labels), treeSet)
        AclWriteGrant.backfillLabels(workspace, ctx.api)
        return ctx
      }

      // Each unlabeled entry inherits its parent's label again, with its subtree, through an
      // empty label ACL: a top-level file and a directory below a labeled one. Files below the
      // top level, links, and the subtree of an unlabeled entry are not inspected, and no path lock is held.
      const res = backfillFor([path('labeled'), path('labeled/deep-labeled')])
      assert.equal(res.getLockCalls(), 0, 'backfillLabels must not acquire withPathLock around TreeSetNamedSecurityInfoW')
      assert.deepEqual(walks.map(([target]) => target).sort(), [path('labeled/deep-unlabeled'), path('top.txt')])
      for (const [, objectType, information, owner, group, dacl, sacl, ...rest] of walks) {
        assert.deepEqual([objectType, information, owner, group, dacl, ...rest], [1, 16, null, null, null, 1, null, 1, null])
        assert.notEqual(sacl, null)
      }
      for (const skipped of ['link', 'labeled/inner.txt', 'labeled/deep-unlabeled/deeper']) assert.ok(!res.inspected.includes(path(skipped)), skipped)

      // A tree whose entries all carry a label is left alone.
      walks.length = 0
      backfillFor(['top.txt', 'labeled', 'labeled/deep-labeled', 'labeled/deep-unlabeled', 'labeled/deep-unlabeled/deeper'].map(path))
      assert.equal(walks.length, 0)

      // The search stops after 2000 label reads: here the top level uses them all up.
      const wide = join(base, 'wide')
      const folders = Array.from({ length: 2001 }, (_, index) => join(wide, `d${index}`))
      for (const folder of folders) mkdirSync(folder, { recursive: true })
      mkdirSync(join(folders[0], 'unlabeled'))
      assert.equal(backfillFor(folders, wide).inspected.length, 2000)
      assert.equal(walks.length, 0)

      // The repair is best effort: its failure does not fail backfillLabels.
      assert.doesNotThrow(() => backfillFor([path('labeled')], root, () => { throw new Error('TreeSetNamedSecurityInfoW') }))

      // grantWrite (add) no longer scans children or calls treeSetNamedSecurityInfoW synchronously.
      walks.length = 0
      const addCtx = bindings(koffi, root, base, new Set(), (...args) => { walks.push(args); return 0 })
      AclWriteGrant.create(workspaceWriteSid(root), addCtx.api).add(root, true)
      assert.equal(addCtx.inspected.length, 0, 'grant.add must not scan children synchronously')
      assert.equal(walks.length, 0, 'grant.add must not call treeSetNamedSecurityInfoW synchronously')

      // AclWriteGrant.hasExactGrant performs an O(1) root-only check without inspecting children or locking.
      const GRANT_MASK = (0x00120116 | 0x00010000 | 0x0040) & ~0x00020000
      const exactRootDacl = buildAcl(koffi, [
        { type: 0x1, flags: 0x2, mask: 0x0040, subAuthority: 1 }, // DENY FILE_DELETE_CHILD to World
        { type: 0x0, flags: 0x3, mask: GRANT_MASK, subAuthority: 1001 }, // ALLOW GRANT_MASK to writeSid
      ])
      const ungrantedCtx = bindings(koffi, root, base, new Set(), () => 0)
      assert.equal(AclWriteGrant.hasExactGrant(root, workspaceWriteSid(root), ungrantedCtx.api), false)
      assert.equal(ungrantedCtx.inspected.length, 0)
      assert.equal(ungrantedCtx.getLockCalls(), 0)

      const grantedCtx = bindings(koffi, root, base, new Set([root]), () => 0, { rootDacl: exactRootDacl })
      assert.equal(AclWriteGrant.hasExactGrant(root, workspaceWriteSid(root), grantedCtx.api), true)
      assert.equal(grantedCtx.inspected.length, 0)
      assert.equal(grantedCtx.getLockCalls(), 0)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
}
