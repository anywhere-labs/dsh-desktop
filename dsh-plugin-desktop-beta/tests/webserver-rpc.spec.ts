import { expect, it } from 'vitest'
import { rpcEndpoint } from '../src/webserver.ts'

it('names the RPC endpoint of an /api request from its path, never its query', () => {
  expect(rpcEndpoint('/api/session/list')).toBe('session/list')
  expect(rpcEndpoint('/api/session.controller/send?token=private')).toBe('session.controller/send')
  for (const url of [undefined, '/', '/api', '/api/', '/api//x', '/api/../secret', '/api/a b', '/api/a/b/c/d/e', `/api/${'x'.repeat(65)}`, '/apix/y', '/static/app.js']) {
    expect(rpcEndpoint(url)).toBeUndefined()
  }
})
