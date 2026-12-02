import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extractPresentedToken,
  isAllowedOriginHeader,
  isLoopbackHostHeader,
} from '../../src/aap/local-transports.js'

test('isLoopbackHostHeader allows strictly matching loopback Host headers and blocks DNS rebinding', () => {
  assert.equal(isLoopbackHostHeader('127.0.0.1:43210', 43210), true)
  assert.equal(isLoopbackHostHeader('localhost:43210', 43210), true)
  assert.equal(isLoopbackHostHeader('LOCALHOST:43210', 43210), true)
  assert.equal(isLoopbackHostHeader('[::1]:43210', 43210), true)
  assert.equal(isLoopbackHostHeader('127.0.0.1', 80), true)
  assert.equal(isLoopbackHostHeader('localhost', 80), true)

  // Reject wrong ports, non-loopback domains, wildcard addresses and empty/missing hosts
  assert.equal(isLoopbackHostHeader('127.0.0.1:9999', 43210), false)
  assert.equal(isLoopbackHostHeader('127.0.0.1', 43210), false)
  assert.equal(isLoopbackHostHeader('evil.example:43210', 43210), false)
  assert.equal(isLoopbackHostHeader('127.0.0.1.evil.example:43210', 43210), false)
  assert.equal(isLoopbackHostHeader('localhost.attacker.test:43210', 43210), false)
  assert.equal(isLoopbackHostHeader('0.0.0.0:43210', 43210), false)
  assert.equal(isLoopbackHostHeader('[::]:43210', 43210), false)
  assert.equal(isLoopbackHostHeader('', 43210), false)
  assert.equal(isLoopbackHostHeader(undefined, 43210), false)
})

test('isAllowedOriginHeader blocks browser origins by default and honors explicit allowlist', () => {
  const empty = new Set<string>()
  assert.equal(isAllowedOriginHeader(undefined, empty), true)
  assert.equal(isAllowedOriginHeader('https://evil.example', empty), false)
  assert.equal(isAllowedOriginHeader('http://localhost:3000', empty), false)
  assert.equal(isAllowedOriginHeader('null', empty), false)
  assert.equal(isAllowedOriginHeader('', empty), false)
  assert.equal(isAllowedOriginHeader(['http://localhost:3000'], empty), false)

  const allowed = new Set<string>(['http://127.0.0.1:3000'])
  assert.equal(isAllowedOriginHeader('http://127.0.0.1:3000', allowed), true)
  assert.equal(isAllowedOriginHeader('http://evil.example', allowed), false)
})

test('extractPresentedToken reads Bearer or X-AA-Token headers only', () => {
  assert.equal(extractPresentedToken({ authorization: 'Bearer secret-token' }), 'secret-token')
  assert.equal(extractPresentedToken({ authorization: 'bearer   secret-token  ' }), 'secret-token')
  assert.equal(extractPresentedToken({ 'x-aa-token': 'alt-token' }), 'alt-token')
  assert.equal(extractPresentedToken({ authorization: 'Basic dXNlcjpwYXNz' }), undefined)
  assert.equal(extractPresentedToken({ authorization: 'Bearer ' }), undefined)
  assert.equal(extractPresentedToken({}), undefined)
})
