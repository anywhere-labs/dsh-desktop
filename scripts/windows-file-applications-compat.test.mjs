/** Exercise the installed Windows file-association adapter's per-handler fault tolerance in Beta and Next. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const PACKAGE = '@deepseek-ai/dsh-native-command'

function nativeCommandPath(workspace) {
  try {
    return createRequire(resolve(workspace, 'package.json')).resolve(PACKAGE)
  } catch (error) {
    // check:layout also runs in CI jobs that do not install runtime dependencies.
    if (error?.code === 'MODULE_NOT_FOUND' && String(error.message).includes(`'${PACKAGE}'`)) return undefined
    throw error
  }
}

function captureScript(stdout) {
  const scripts = []
  const run = async (command, args) => {
    assert.equal(command, 'powershell.exe')
    const fileFlag = args.indexOf('-File')
    assert.notEqual(fileFlag, -1, 'expected PowerShell -File invocation')
    scripts.push(readFileSync(args[fileFlag + 1], 'utf8'))
    return { stdout, stderr: '' }
  }
  return { scripts, run }
}

// Stable is frozen on the unpatched upstream adapter.
for (const workspace of ['dsh-plugin-desktop-beta', 'dsh-desktop-next']) {
  const entry = nativeCommandPath(workspace)
  test(`${workspace}: Windows file association enumeration and open skip broken Shell handlers`, {
    skip: entry === undefined && 'runtime dependencies are not installed; run corepack yarn install',
  }, async () => {
    const { nativeFileApplications, openNativeFileApplication } = await import(pathToFileURL(entry).href)
    const signal = new AbortController().signal

    const listCapture = captureScript('[{"id":"C:\\\\Windows\\\\notepad.exe","name":"Notepad","default":true,"icon":null}]')
    const apps = await nativeFileApplications('C:\\workspace\\note.txt', signal, { platform: 'win32', run: listCapture.run })
    assert.equal(apps.length, 1)
    assert.equal(apps[0].id, 'C:\\Windows\\notepad.exe')

    const openCapture = captureScript('')
    await openNativeFileApplication('C:\\workspace\\note.txt', 'C:\\Windows\\notepad.exe', signal, {
      platform: 'win32',
      run: openCapture.run,
    })

    // Carry patches/dsh-native-command@<version>.patch to every new runtime until upstream guards GetName/GetUIName (#1755).
    const listScript = listCapture.scripts[0]
    const listStart = listScript.indexOf('public static Application[] List(string path)')
    const openStart = listScript.indexOf('static void OpenRegistered(string path, string application)')
    assert.notEqual(listStart, -1)
    assert.notEqual(openStart, -1)

    const listBody = listScript.slice(listStart, openStart)
    assert.match(
      listBody,
      /try\s*\{\s*handler\.GetName\(out id\);\s*handler\.GetUIName\(out name\);\s*\}\s*catch\s*\(Exception\)\s*\{\s*return;\s*\}/,
      'List() must isolate GetName/GetUIName failures per handler',
    )
    assert.match(
      listBody,
      /if\s*\(String\.IsNullOrEmpty\(id\)\s*\|\|\s*name == null\)\s*return;/,
      'List() must skip handlers with null or empty identity metadata',
    )

    const openScript = openCapture.scripts[0]
    const openBody = openScript.slice(openScript.indexOf('static void OpenRegistered(string path, string application)'))
    const probeIndex = openBody.indexOf('try { handler.GetName(out probed); } catch (Exception) { return; }')
    const unguardedGetNameIndex = openBody.indexOf('string id; handler.GetName(out id);')
    assert.notEqual(probeIndex, -1, 'OpenRegistered() must isolate GetName failures per handler')
    assert.ok(
      probeIndex < unguardedGetNameIndex,
      'OpenRegistered() must guard handler.GetName before the unguarded lookup',
    )
    assert.ok(
      openBody.indexOf('handler.Invoke(data);') > unguardedGetNameIndex,
      'OpenRegistered() must preserve handler.Invoke error propagation',
    )
  })
}
