import { expect, it } from 'vitest'
import { electronDataError, loginStorageHint } from '../src/startup-permissions.ts'

const directory = 'C:\\Example\\.dsh\\electron-user-data'
const start = '[info] [desktop] host.start.start (example)'
const provider = 'No Host authentication provider offers a sign-in address for the Desktop window'
const auth = 'Desktop Host authentication failed'
const lock = "EPERM: operation not permitted, open 'private-path/.credentials.yaml.lock'"
const write = 'Browser login storage unavailable TOKEN_LOGIN_WRITE_UNAVAILABLE'

it.each(['EPERM', 'EACCES'])('explains %s before the renderer starts without copying the raw error', code => {
  const error = Object.assign(new Error('private detail'), { code })
  for (const language of ['zh', 'en'] as const) {
    const message = electronDataError(error, directory, language)?.message
    expect(message).toContain(directory)
    expect(message).toContain(code)
    expect(message).not.toContain('private detail')
  }
})

it('does not relabel non-permission errors or rejected directory links', () => {
  expect(electronDataError(Object.assign(new Error(), { code: 'ENOSPC' }), directory, 'en')).toBeUndefined()
  expect(electronDataError(new Error('Expected a real directory'), directory, 'zh')).toBeUndefined()
})

it('distinguishes lock access from login storage writes and keeps raw diagnostics out of hints', () => {
  const hint = loginStorageHint(provider, `${start}\n${lock}`, 'en')
  expect(hint).toContain('lock file')
  expect(hint).not.toContain('private-path')
  expect(loginStorageHint(provider, `${start}\n${lock.replace('EPERM', 'EACCES')}`, 'zh')).toContain('锁文件')
  expect(loginStorageHint(auth, `${start}\n${write}`, 'zh')).toContain('无法保存登录状态')
  expect(loginStorageHint(auth, `${start}\n${write}`, 'en')).toContain('.credentials.yaml')
})

it('does not blame storage for another failure or reuse evidence across runs and retries', () => {
  expect(loginStorageHint('fetch failed', `${start}\n${write}`, 'en')).toBeUndefined()
  expect(loginStorageHint(auth, write, 'en')).toBeUndefined()
  expect(loginStorageHint(auth, `${start}\n${write}\n[electron] run.start`, 'en')).toBeUndefined()
  expect(loginStorageHint(auth, `${start}\n${lock}\n${start}`, 'en')).toBeUndefined()
  expect(loginStorageHint(auth, `${start}\nEPERM: something else\n.credentials.yaml.lock`, 'en')).toBeUndefined()
  expect(loginStorageHint(auth, `${start}\nTOKEN_LOGIN_LIFETIME_UNAVAILABLE`, 'en')).toBeUndefined()
})
