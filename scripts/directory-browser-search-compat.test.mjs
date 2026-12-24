/**
 * Exercise the installed remote-environment initial-directory fallback and
 * directory-browser auto-search patches in Beta and Next.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'

const REPO = resolve(import.meta.dirname, '..')

function loadTypeScript() {
  try {
    return createRequire(resolve(REPO, 'dsh-plugin-desktop-beta/package.json'))('typescript')
  } catch (error) {
    if (error?.code === 'MODULE_NOT_FOUND' && String(error.message).includes("'typescript'")) return undefined
    throw error
  }
}

const ts = loadTypeScript()
const skip = ts === undefined && 'typescript is not installed; run `corepack yarn install`'

function only(file, predicate, description) {
  const matches = []
  const visit = node => {
    if (predicate(node)) matches.push(node)
    ts.forEachChild(node, visit)
  }
  visit(file)
  assert.equal(matches.length, 1, `Expected one ${description}`)
  return matches[0].getText(file)
}

function functionDeclaration(file, name) {
  return only(file, node => ts.isFunctionDeclaration(node) && node.name?.text === name, `${name} function`)
}

const plain = value => JSON.parse(JSON.stringify(value))

for (const workspace of ['dsh-plugin-desktop-beta', 'dsh-desktop-next']) {
  test(`${workspace}: remote environment initial browse falls back to remote home/cwd on missing local startDirectory`, { skip }, async () => {
    const req = createRequire(resolve(REPO, workspace, 'package.json'))
    let execHostManifestPath
    try { execHostManifestPath = req.resolve('@deepseek-ai/dsh-client-ui-exec-host/package.json') } catch {}
    if (execHostManifestPath !== undefined) {
      // Upstream dsh 0.3.0 (#10101) absorbed the remote-home default natively: listDirectories(handle, undefined) resolves capabilities.home.
      const pkg = JSON.parse(readFileSync(execHostManifestPath, 'utf8'))
      const { Context } = await import(pathToFileURL(req.resolve('@deepseek-ai/cordis')).href)
      const { ExecHostOptionService } = await import(pathToFileURL(join(dirname(execHostManifestPath), pkg.exports['.'].default)).href)
      const { HarnessError } = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-error')).href)

      const listedDirs = []
      const execHosts = {
        list: () => [{ handle: 'ssh-tx', displayName: 'tx' }],
        handle: value => value,
        capabilities: async () => ({ platform: 'linux', cwd: '/home/remote-user', home: '/home/remote-user', sandbox: { enforcement: 'none', runners: [] } }),
      }
      const ctx = new Context()
      ctx.provide('execHosts', execHosts)
      ctx.provide('execHostPolicy', { localAlias: 'local' })
      const service = new ExecHostOptionService(ctx, { workspaces: tmpdir() })
      service.files = {
        registry: execHosts,
        files: {
          files: () => ({
            resolve: async (targetPath) => {
              listedDirs.push(targetPath)
              if (targetPath === '/home/remote-user') return { displayPath: '/home/remote-user' }
              throw new HarnessError(`cannot list ${JSON.stringify(targetPath)}: not found`, 'FS_NOT_FOUND')
            },
            listDir: async () => [
              { name: 'workspace', type: 'directory', target: { displayPath: '/home/remote-user/workspace' } },
              { name: 'README.md', type: 'file', target: { displayPath: '/home/remote-user/README.md' } },
            ],
            processPath: target => target.displayPath,
          }),
        },
      }
      const signal = new AbortController().signal
      const homeListing = await service.listDirectories('ssh-tx', undefined, signal)
      assert.equal(homeListing.path, '/home/remote-user')
      assert.equal(homeListing.home, '/home/remote-user')
      assert.deepEqual(homeListing.directories, [{ name: 'workspace', path: '/home/remote-user/workspace', hidden: false }])
      await assert.rejects(
        () => service.listDirectories('ssh-tx', '/Users/mac/java-prj', signal),
        error => error.code === 'execHostOption/not-a-directory',
      )
      assert.deepEqual(listedDirs, ['/home/remote-user', '/Users/mac/java-prj'])
      return
    }
    const manifestPath = req.resolve('@deepseek-ai/dsh-client-ui-environment/package.json')
    const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))

    // 1. Host side: passing "" resolves environments.capabilities(handle).cwd and lists that directory.
    const { Context } = await import(pathToFileURL(req.resolve('@deepseek-ai/cordis')).href)
    const { EnvironmentOptionService } = await import(pathToFileURL(join(dirname(manifestPath), pkg.exports['.'].default)).href)
    const { HarnessError } = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-error')).href)

    const listedDirs = []
    const environments = {
      list: () => [{ handle: 'ssh-tx', displayName: 'tx' }],
      handle: value => value,
      capabilities: async () => ({ platform: 'linux', cwd: '/home/remote-user', sandbox: { enforcement: 'none', runners: [] } }),
    }
    const ctx = new Context()
    ctx.provide('environments', environments)
    const service = new EnvironmentOptionService(ctx)
    // Inject a fake EnvironmentFiles adapter so we test listDirectories without spawning SSH.
    service.files = {
      registry: environments,
      files: {
        files: () => ({
          resolve: async (targetPath) => {
            listedDirs.push(targetPath)
            if (targetPath === '/home/remote-user') return { displayPath: '/home/remote-user' }
            throw new HarnessError(`cannot list ${JSON.stringify(targetPath)}: not found`, 'FS_NOT_FOUND')
          },
          listDir: async () => [
            { name: 'workspace', type: 'directory', target: { displayPath: '/home/remote-user/workspace' } },
            { name: 'README.md', type: 'file', target: { displayPath: '/home/remote-user/README.md' } },
          ],
          processPath: target => target.displayPath,
        }),
      },
    }

    const signal = new AbortController().signal
    const homeListing = await service.listDirectories('ssh-tx', '', signal)
    assert.equal(homeListing.path, '/home/remote-user')
    assert.deepEqual(homeListing.directories, [{ name: 'workspace', path: '/home/remote-user/workspace', hidden: false }])

    await assert.rejects(
      () => service.listDirectories('ssh-tx', '/Users/mac/java-prj', signal),
      error => error.code === 'environmentOption/not-a-directory',
    )
    assert.deepEqual(listedDirs, ['/home/remote-user', '/Users/mac/java-prj'])

    // 2. Client side: execute ReadyOption's listDirectory callback from the installed bundle.
    const clientEntry = join(dirname(manifestPath), pkg.exports['./client'].default)
    const clientSource = readFileSync(clientEntry, 'utf8')
    const clientFile = ts.createSourceFile(clientEntry, clientSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    const readyOptionSource = functionDeclaration(clientFile, 'ReadyOption')
    const browserListingSource = functionDeclaration(clientFile, 'browserListing')

    const makeHarness = ({ selection, startDirectory, rpc }) => {
      const states = [false, { handle: 'ssh-tx', displayName: 'tx' }, undefined, false]
      let stateIdx = 0
      let capturedListDirectory
      const react = {
        useState: initial => [states[stateIdx++] ?? initial, () => {}],
        useRef: initial => ({ current: initial }),
        useCallback: fn => {
          if (capturedListDirectory === undefined && fn.toString().includes('no environment is being browsed')) {
            capturedListDirectory = fn
          }
          return fn
        },
      }
      const noop = () => null
      const ready = runInNewContext(`(() => {
        const react = __react;
        const react_jsx_runtime = { jsx: __noop, jsxs: __noop };
        const EnvironmentOption_module_css_default = {};
        const _deepseek_ai_dsh_client_ui_primitives_client = {
          Menu: __noop,
          Tooltip: __noop,
          IconChevronDownOutlineRegular: __noop,
        };
        const HOST = 'host:';
        const LOCAL = 'local';
        const hostIcon = null;
        const tipOf = () => '';
        const refusalTextOf = () => '';
        ${browserListingSource}
        ${readyOptionSource}
        return ReadyOption;
      })()`, { __react: react, __noop: noop, AbortController, AbortSignal })
      ready({
        state: { hosts: [{ handle: 'ssh-tx', displayName: 'tx' }], selection, startDirectory },
        listDirectories: rpc,
        select: async () => ({ ok: true, value: null }),
        clear: async () => ({ ok: true, value: undefined }),
        t: key => key,
        renderFactorySlot: () => null,
      })
      assert.equal(typeof capturedListDirectory, 'function', 'expected ReadyOption to create listDirectory callback')
      return capturedListDirectory
    }

    // Initial open (path === undefined): missing macOS path falls back to "" (remote cwd).
    const calls1 = []
    const list1 = makeHarness({
      selection: null,
      startDirectory: '/Users/mac/java-prj',
      rpc: async (handle, requestedPath) => {
        calls1.push([handle, requestedPath])
        if (requestedPath === '/Users/mac/java-prj') {
          return { ok: false, error: { code: 'environmentOption/not-a-directory', message: 'not found' } }
        }
        return {
          ok: true,
          value: {
            path: '/home/remote-user',
            root: '/',
            crumbs: [{ name: '/', path: '/', hidden: false }, { name: 'remote-user', path: '/home/remote-user', hidden: false }],
            directories: [{ name: 'workspace', path: '/home/remote-user/workspace', hidden: false }],
            truncated: false,
          },
        }
      },
    })
    const initialResult = await list1(undefined)
    assert.equal(initialResult.path, '/home/remote-user')
    assert.deepEqual(calls1, [['ssh-tx', '/Users/mac/java-prj'], ['ssh-tx', '']])

    // Explicit path (path !== undefined): missing directory must NOT fall back to "".
    const calls2 = []
    const list2 = makeHarness({
      selection: null,
      startDirectory: '/Users/mac/java-prj',
      rpc: async (handle, requestedPath) => {
        calls2.push([handle, requestedPath])
        return { ok: false, error: { code: 'environmentOption/not-a-directory', message: 'cannot list "/nope": not found' } }
      },
    })
    await assert.rejects(() => list2('/nope'), /cannot list "\/nope": not found/)
    assert.deepEqual(calls2, [['ssh-tx', '/nope']])

    // Unavailable error on initial open must NOT retry "".
    const calls3 = []
    const list3 = makeHarness({
      selection: null,
      startDirectory: '/Users/mac/java-prj',
      rpc: async (handle, requestedPath) => {
        calls3.push([handle, requestedPath])
        return { ok: false, error: { code: 'environmentOption/unavailable', message: 'ssh unreachable' } }
      },
    })
    await assert.rejects(() => list3(undefined), /ssh unreachable/)
    assert.deepEqual(calls3, [['ssh-tx', '/Users/mac/java-prj']])

    // Re-opening a host that is already selected starts from selection.cwd first.
    const calls4 = []
    const list4 = makeHarness({
      selection: { host: 'ssh-tx', cwd: '/srv/app' },
      startDirectory: '/Users/mac/java-prj',
      rpc: async (handle, requestedPath) => {
        calls4.push([handle, requestedPath])
        return {
          ok: true,
          value: { path: '/srv/app', root: '/', crumbs: [], directories: [], truncated: false },
        }
      },
    })
    const reopened = await list4(undefined)
    assert.equal(reopened.path, '/srv/app')
    assert.deepEqual(calls4, [['ssh-tx', '/srv/app']])
  })

  test(`${workspace}: directory browser auto-searches partial paths, ranks prefix before substring, and resolves Tab/Enter`, { skip }, () => {
    const req = createRequire(resolve(REPO, workspace, 'package.json'))
    const manifestPath = req.resolve('@deepseek-ai/dsh-client-ui-directory-picker-browse/package.json')
    const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const entry = join(dirname(manifestPath), pkg.exports['./client'].default)
    const source = readFileSync(entry, 'utf8')
    const file = ts.createSourceFile(entry, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)

    const helpers = runInNewContext(`(() => {
      ${functionDeclaration(file, 'separatorOf')}
      ${functionDeclaration(file, 'levelDirectory')}
      ${functionDeclaration(file, 'draftDirectory')}
      ${functionDeclaration(file, 'draftDirectoryFallback')}
      ${functionDeclaration(file, 'matchingEntries')}
      ${functionDeclaration(file, 'readDraft')}
      ${functionDeclaration(file, 'visibleEntries')}
      return { draftDirectoryFallback, matchingEntries, readDraft, visibleEntries };
    })()`)

    // 1. Directory extraction works even when no level is loaded yet (empty/error dialog state).
    assert.equal(helpers.draftDirectoryFallback('/wo'), '/')
    assert.equal(helpers.draftDirectoryFallback('/home/wo'), '/home/')
    assert.equal(helpers.draftDirectoryFallback('wo'), null)
    assert.equal(helpers.draftDirectoryFallback('C:\\wo'), 'C:\\')
    assert.equal(helpers.draftDirectoryFallback('C:/Users/wo'), 'C:/Users/')

    const rootListing = { path: '/', crumbs: [{ name: '/', path: '/', hidden: false }], entries: [], truncated: false }
    const homeListing = {
      path: '/home/dev',
      crumbs: [{ name: '/', path: '/', hidden: false }, { name: 'home', path: '/home', hidden: false }, { name: 'dev', path: '/home/dev', hidden: false }],
      entries: [],
      truncated: false,
    }

    // 2. Typing "/wo" from "/" filters immediately; from "/home/dev" signals preview of "/".
    assert.deepEqual(plain(helpers.readDraft(rootListing, '/wo', null)), { directory: '/', tail: 'wo' })
    assert.deepEqual(plain(helpers.readDraft(homeListing, '/wo', null)), { directory: '/', tail: null })
    // Typing bare "wo" without "/" filters the current level directly.
    assert.deepEqual(plain(helpers.readDraft(homeListing, 'wo', null)), { directory: '/home/dev/', tail: 'wo' })
    assert.deepEqual(plain(helpers.readDraft(homeListing, 'C:', null)), { directory: null, tail: null })

    // 3. Prefix matches rank ahead of substring matches; hidden folders stay hidden unless dot-prefixed or toggled on.
    const entries = [
      { name: 'bin', path: '/bin', hidden: false },
      { name: 'my-work', path: '/my-work', hidden: false },
      { name: 'work', path: '/work', hidden: false },
      { name: 'workspace', path: '/workspace', hidden: false },
      { name: '.work-cache', path: '/.work-cache', hidden: true },
    ]
    assert.deepEqual(
      plain(helpers.visibleEntries(entries, null, false, 'wo')).map(e => e.name),
      ['work', 'workspace', 'my-work'],
    )
    assert.deepEqual(
      plain(helpers.visibleEntries(entries, null, false, 'space')).map(e => e.name),
      ['workspace'],
    )
    assert.deepEqual(
      plain(helpers.visibleEntries(entries, null, false, '.wo')).map(e => e.name),
      ['.work-cache'],
    )
    assert.deepEqual(
      plain(helpers.visibleEntries(entries, null, true, 'wo')).map(e => e.name),
      ['work', 'workspace', 'my-work', '.work-cache'],
    )
    // Unmatched tail keeps the non-hidden level visible instead of blanking the pane.
    assert.deepEqual(
      plain(helpers.visibleEntries(entries, null, false, 'zzz')).map(e => e.name),
      ['bin', 'my-work', 'work', 'workspace'],
    )

    // 4. Verify the installed bundle wires the null-current draft preview, Tab autocomplete, and Enter fallback.
    assert.match(source, /if\(current===null\)\{const directory=draftDirectoryFallback\(pathDraft\);if\(directory!==null\)previewDraftLevel\(directory\);return\}/)
    assert.match(source, /event\.key===`Tab`&&!event\.shiftKey&&!composingRef\.current/)
    assert.match(source, /allowFallback:false/)
  })
}
