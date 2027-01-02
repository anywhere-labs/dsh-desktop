import { describe, expect, it } from 'vitest'
import { SAFE_ARGUMENT } from '../src/relaunch.ts'
import { electronUserDataDialog, errorCodeOf, isPermissionOrReadOnlyError } from '../src/startup-storage-error.ts'

describe('startup storage error helpers', () => {
  it('extracts error codes directly and through bounded cause chains', () => {
    const eperm = Object.assign(new Error('mkdir failed'), { code: 'EPERM' })
    const wrapped = new Error('outer', { cause: new Error('middle', { cause: Object.assign(new Error('inner'), { code: 'EACCES' }) }) })
    const deep = new Error('1', { cause: new Error('2', { cause: new Error('3', { cause: new Error('4', { cause: new Error('5', { cause: Object.assign(new Error('6'), { code: 'EROFS' }) }) }) }) }) })
    const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' })

    expect(errorCodeOf(eperm)).toBe('EPERM')
    expect(errorCodeOf(wrapped)).toBe('EACCES')
    expect(errorCodeOf(deep)).toBeUndefined()
    expect(errorCodeOf(enoent)).toBe('ENOENT')
    expect(errorCodeOf(new Error('plain'))).toBeUndefined()
    expect(errorCodeOf(null)).toBeUndefined()

    expect(isPermissionOrReadOnlyError(eperm)).toBe(true)
    expect(isPermissionOrReadOnlyError(wrapped)).toBe(true)
    expect(isPermissionOrReadOnlyError(Object.assign(new Error('ro'), { code: 'EROFS' }))).toBe(true)
    expect(isPermissionOrReadOnlyError(enoent)).toBe(false)
    expect(isPermissionOrReadOnlyError(new Error('plain'))).toBe(false)
  })

  it('builds localized non-destructive guidance for electron-user-data startup failures', () => {
    const home = 'C:\\Users\\Demo\\.dsh-beta'
    const directory = `${home}\\electron-user-data`
    const error = Object.assign(new Error(`EPERM: operation not permitted, mkdir '${directory}'`), { code: 'EPERM' })

    const zh = electronUserDataDialog({ home, directory, dataSource: 'default', error, language: 'zh' })
    expect(zh.title).toBe('DSH Desktop Beta 无法启动')
    expect(zh.message).toContain('electron-user-data')
    expect(zh.detail).toContain(home)
    expect(zh.detail).toContain(directory)
    expect(zh.detail).toContain('EPERM')
    expect(zh.detail).toContain(SAFE_ARGUMENT)
    expect(zh.detail).toContain('DSH_DESKTOP_NEXT_HOME')
    expect(zh.detail).toContain('不会自动提权')
    expect(zh.detail).toContain('清空凭证')
    expect(zh.detail).toContain('切换到空目录')

    const en = electronUserDataDialog({ home, directory, dataSource: 'environment', error, language: 'en' })
    expect(en.title).toBe('DSH Desktop Beta cannot start')
    expect(en.message).toContain('electron-user-data')
    expect(en.detail).toContain('environment variable')
    expect(en.detail).toContain(home)
    expect(en.detail).toContain(directory)
    expect(en.detail).toContain('EPERM')
    expect(en.detail).toContain(SAFE_ARGUMENT)
    expect(en.detail).toContain('DSH_DESKTOP_NEXT_HOME')
    expect(en.detail).toContain('will not elevate privileges')
    expect(en.detail).toContain('clear credentials')
    expect(en.detail).toContain('switch to an empty directory')
  })

  it('prepends the error code when the message omits it and masks secret-like values', () => {
    const text = electronUserDataDialog({
      home: '/data',
      directory: '/data/electron-user-data',
      dataSource: 'desktop',
      error: Object.assign(new Error('access denied token=secretvalue'), { code: 'EACCES' }),
      language: 'en',
    })
    expect(text.detail).toContain('EACCES: access denied token=****')
    expect(text.detail).not.toContain('secretvalue')
  })
})
