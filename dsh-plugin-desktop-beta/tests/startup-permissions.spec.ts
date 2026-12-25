import { expect, it } from 'vitest'
import { loginStorageHint } from '../src/startup-permissions.ts'

const start = '[info] [desktop] host.start.start (example)'
const provider = 'No Host authentication provider offers a sign-in address for the Desktop window'
const auth = 'Desktop Host authentication failed'
const lock = "EPERM: operation not permitted, open 'private-path/.credentials.yaml.lock'"
const write = 'Browser login storage unavailable TOKEN_LOGIN_WRITE_UNAVAILABLE'

it('requires current write evidence even for the Host storage error', () => {
  const failure = 'Desktop Host login storage unavailable (HTTP 503)'
  expect(loginStorageHint(failure, `${start}\n${write}`, 'zh')).toContain('无法保存登录状态')
  expect(loginStorageHint(failure, `${start}\n${write}\n${start}`, 'en')).toBeUndefined()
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
