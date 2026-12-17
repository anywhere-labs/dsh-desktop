import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { dirname, join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const output = join(repoRoot, '.build')
await mkdir(output, { recursive: true })
const env = {
  ...process.env,
  PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
}
execFileSync('yarn', ['workspace', 'dsh-web-copilot', 'build'], {
  cwd: repoRoot,
  env,
  stdio: 'inherit',
})

const stage = await mkdtemp(join(output, 'web-companion-copilot-'))
const bundle = join(stage, 'dsh-web-companion')
const copilot = join(bundle, 'plugins', 'dsh-web-copilot')
const workhub = join(bundle, 'plugins', 'workhub')
await mkdir(copilot, { recursive: true })
await mkdir(workhub, { recursive: true })

const copilotSource = join(repoRoot, 'dsh-web-copilot')
for (const name of ['package.json', 'cordis.patch.yml', 'locale', 'README.md', 'README.zh.md', 'docs/screens']) {
  await cp(join(copilotSource, name), join(copilot, name), { recursive: true })
}
await cp(join(copilotSource, 'lib'), join(copilot, 'lib'), { recursive: true })

for (const name of ['launch.sh', 'profile.json', 'cordis.patch.yml', 'README.md']) {
  await cp(join(here, name), join(bundle, name))
}
// WorkHub lives in its own repository now; the former dsh-workhub subtree is gone.
const workhubSource = process.env.WORKHUB_SOURCE ?? '/home/fate/Tools/Deepseek/dsh-workhub'
for (const name of ['index.js', 'client.js', 'cordis.patch.yml', 'lib', 'locale', 'icon.svg', 'screenshots.json', 'docs/screens', 'assets/icon-180.png', 'package.json', 'LICENSE']) {
  await cp(join(workhubSource, name), join(workhub, name), { recursive: true })
}
const archive = join(output, 'DSH-Web-Companion-2.0.19-copilot-plugin.tar.gz')
execFileSync('tar', ['-czf', archive, '-C', stage, 'dsh-web-companion'])
await rm(stage, { recursive: true, force: true })
console.log(archive)
