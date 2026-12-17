import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../dsh-desktop-next/package.json', import.meta.url))
const { chromium } = require('playwright')
const archive = process.argv[2]
assert(archive, 'pass the built companion archive')
const root = await mkdtemp(join(tmpdir(), 'dsh-web-companion-test-'))
let child, browser
let output = ''
try {
  execFileSync('tar', ['-xzf', archive, '-C', root])
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()))
  const testBin = join(root, 'test-bin')
  await mkdir(join(root, 'Documents'), { recursive: true })
  await mkdir(testBin, { recursive: true })
  const xdgUserDir = join(testBin, 'xdg-user-dir')
  await writeFile(xdgUserDir, '#!/bin/sh\n[ "$1" = DOCUMENTS ] || exit 2\nprintf "%s\\n" "$HOME/Documents"\n', { mode: 0o755 })
  const env = {
    ...process.env,
    HOME: root,
    DSH_HOME: join(root, '.dsh'),
    NO_COLOR: '1',
    PATH: `${testBin}${delimiter}${process.env.PATH ?? ''}`,
  }
  delete env.DISPLAY
  delete env.WAYLAND_DISPLAY
  const manifestPath = join(env.DSH_HOME, 'profiles/web-workhub/package.json')
  const manifest = JSON.parse(await readFile(join(root, 'dsh-web-companion/profile.json'), 'utf8'))
  manifest.description = 'User-customized existing Profile'
  const existing = JSON.stringify(manifest, null, 4) + '\n'
  await mkdir(join(env.DSH_HOME, 'profiles/web-workhub'), { recursive: true })
  await writeFile(manifestPath, existing)
  const patchPath = join(root, 'dsh-web-companion/cordis.patch.yml')
  const patch = await readFile(patchPath, 'utf8')
  await writeFile(patchPath, `${patch}\n- id: workspace-controller\n  config:\n    documentsDirectory: ${JSON.stringify(join(root, 'Documents'))}\n`)
  child = spawn('sh', [join(root, 'dsh-web-companion/launch.sh'), String(port)], { env })
  child.stdout.on('data', data => { output += data })
  child.stderr.on('data', data => { output += data })
  const base = `http://127.0.0.1:${port}`
  let entry
  for (let i = 0; i < 150; i++) {
    entry = output.match(new RegExp(`${base.replaceAll('.', '\\.')}/[^\\s\\x1b]+`))?.[0]
    if (entry || child.exitCode !== null) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert(entry, 'headless server did not print its Web address')
  assert.equal(await readFile(manifestPath, 'utf8'), existing, 'existing Profile manifest must remain unchanged')
  if (process.env.COMPANION_WORKHUB_SMOKE === '1') {
    assert.equal((await fetch(`${base}/api/workhub/status`)).status, 401)
  }
  assert.equal((await fetch(`${base}/api/copilot-authorization`)).status, 401)
  if (process.env.COMPANION_WORKHUB_SMOKE === '1') {
    await access(join(root, '.dsh/profiles/web-workhub/workhub/data.db'))
  }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ['--no-sandbox'] })
  const page = await browser.newPage({ locale: 'en-US' })
  page.on('pageerror', error => console.error('page error:', error.message))
  page.on('console', message => {
    if (message.type() === 'error' && !message.text().includes('415 (Unsupported Media Type)')) {
      console.error('browser console error:', message.text().slice(0, 500))
    }
  })
  await page.goto(entry)
  if (process.env.COMPANION_DEBUG_SCREENSHOT) {
    await page.screenshot({ path: process.env.COMPANION_DEBUG_SCREENSHOT, fullPage: true })
    console.log('Initial page:', (await page.locator('body').innerText()).slice(0, 1600))
  }
  const workspaceButton = page.getByRole('button', { name: 'Choose workspace', exact: true }).first()
  const workspaceLabel = (await workspaceButton.textContent())?.trim()
  if (process.env.COMPANION_DEBUG_SCREENSHOT) console.log('Workspace chooser label:', workspaceLabel)
  if (workspaceLabel !== 'Default workspace') {
    const chosen = join(root, 'chosen-workspace')
    await mkdir(chosen, { recursive: true })
    await workspaceButton.click({ timeout: 8000 })
    const picker = page.getByRole('dialog', { name: 'Select Workspace Directory' })
    await picker.waitFor({ timeout: 8000 })
    await picker.getByRole('button', { name: 'Edit path', exact: true }).click({ timeout: 5000 })
    await picker.getByRole('textbox', { name: 'Edit path', exact: true }).fill(chosen)
    await page.keyboard.press('Enter')
    await picker.getByRole('button', { name: 'Open', exact: true }).click({ timeout: 5000 })
    await picker.waitFor({ state: 'hidden', timeout: 8000 })
  }
  const continueButton = page.getByRole('button', { name: 'Continue', exact: true })
  if (await continueButton.isVisible()) await continueButton.click({ timeout: 5000 })
  await continueButton.waitFor({ state: 'hidden', timeout: 10000 })
  await page.keyboard.press('Escape')
  if (process.env.COMPANION_WORKHUB_SMOKE === '1') {
    const workhub = page.getByRole('button', { name: 'WorkHub', exact: true }).first()
    if (await workhub.isVisible()) {
      await workhub.click({ timeout: 5000 })
    } else {
      await page.getByRole('button', { name: 'More', exact: true }).click({ timeout: 5000 })
      await page.getByText('WorkHub', { exact: true }).last().click({ timeout: 5000 })
    }
    console.log('WorkHub navigation shown and clickable')
    const workhubResponse = await page.evaluate(async () => {
      const response = await fetch('/api/workhub/status')
      return { status: response.status, json: await response.json() }
    })
    assert.equal(workhubResponse.status, 200)
    assert.equal(workhubResponse.json.ok, true)
    console.log('Authenticated WorkHub API: 200')
    if (process.env.COMPANION_DWS_DEVICE_SMOKE === '1') {
      await page.getByRole('button', { name: '数据管理', exact: true }).click({ timeout: 5000 })
      await page.getByRole('button', { name: '重新登录 / 切换组织', exact: true }).click({ timeout: 8000 })
      await page.getByRole('button', { name: /^继\s*续$/ }).click({ timeout: 5000 })
      await page.getByText(/^设备码：/).waitFor({ timeout: 15000 })
      await page.getByRole('button', { name: '打开授权页面', exact: true }).waitFor({ timeout: 5000 })
      const valid = await page.evaluate(async () => {
        const res = await fetch('/api/workhub/auth/dingtalk/login/status')
        const { job } = await res.json()
        return job?.mode === 'device' && job?.status === 'running'
          && new URL(job.url).origin === 'https://login.dingtalk.com' && Boolean(job.code)
      })
      assert.equal(valid, true)
      if (process.env.COMPANION_DWS_SCREENSHOT) {
        await page.screenshot({ path: process.env.COMPANION_DWS_SCREENSHOT, mask: [page.getByText(/^设备码：/)] })
      }
      await page.getByRole('button', { name: /^取\s*消$/ }).click({ timeout: 5000 })
      await page.getByText('已取消登录', { exact: true }).waitFor({ timeout: 5000 })
      console.log('WorkHub browser device flow shows an official authorization link and a code; cancellation works')
    }
  }
  const copilot = await page.evaluate(async () => {
    const response = await fetch('/api/copilot-authorization')
    return { status: response.status, json: await response.json() }
  })
  assert.equal(copilot.status, 200)
  assert.equal(copilot.json.available, true)
  assert.equal(copilot.json.configured, false)
  console.log('Authenticated Copilot API: available, unsigned in')
  await page.getByRole('button', { name: 'Account menu' }).click({ timeout: 5000 })
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click({ timeout: 5000 })
  await page.getByText('Models', { exact: true }).first().click({ timeout: 5000 })
  await page.getByRole('button', { name: 'Add model provider' }).click({ timeout: 5000 })
  await page.getByRole('combobox', { name: 'Provider', exact: true }).selectOption('github-copilot')
  const signIn = page.getByRole('button', { name: 'Sign in with GitHub', exact: true })
  await signIn.waitFor({ timeout: 5000 })
  assert.equal(await signIn.isEnabled(), true)
  console.log('GitHub Copilot sign-in button is visible and enabled')
  const denied = await page.evaluate(async () => (await fetch('/api/copilot-authorization/begin', {
    method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}',
  })).status)
  assert.equal(denied, 415, 'Copilot must reject non-JSON mutations')
  if (process.env.COMPANION_SCREENSHOT) {
    await signIn.scrollIntoViewIfNeeded()
    await page.screenshot({ path: process.env.COMPANION_SCREENSHOT })
  }
} catch (error) {
  console.error(output.replace(/(https?:\/\/[^\s?]+)\?[^\s]+/g, '$1?[redacted]'))
  throw error
} finally {
  await browser?.close()
  if (child && child.exitCode === null && child.signalCode === null) {
    const done = once(child, 'exit')
    child.kill('SIGTERM')
    const deadline = setTimeout(() => child.kill('SIGKILL'), 3000)
    await done
    clearTimeout(deadline)
  }
  await rm(root, { recursive: true, force: true })
}
