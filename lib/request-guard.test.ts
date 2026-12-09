import { describe, expect, it } from 'vitest'
import { checkHost, checkRequest, serverPort } from './request-guard'

const port = 3000

describe('checkHost', () => {
  it('accepts only the two local hosts on the server port', () => {
    expect(checkHost('127.0.0.1:3000', port)).toEqual({ ok: true })
    expect(checkHost('localhost:3000', port)).toEqual({ ok: true })
    for (const host of [null, '', 'evil.example:3000', '127.0.0.1:3001', 'localhost']) {
      expect(checkHost(host, port)).toMatchObject({ ok: false, status: 403 })
    }
  })
})

describe('checkRequest', () => {
  it('allows both local hosts for GET without an Origin', () => {
    expect(checkRequest({ method: 'GET', host: '127.0.0.1:3000', origin: null, port })).toEqual({ ok: true })
    expect(checkRequest({ method: 'HEAD', host: 'localhost:3000', origin: null, port })).toEqual({ ok: true })
  })

  it('allows GET with a foreign Origin, since only state-changing requests need a match', () => {
    expect(
      checkRequest({ method: 'GET', host: 'localhost:3000', origin: 'https://evil.example', port }),
    ).toEqual({ ok: true })
  })

  it('allows same-origin POST, PUT, PATCH, and DELETE on both hosts', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(
        checkRequest({ method, host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', port }),
      ).toEqual({ ok: true })
      expect(
        checkRequest({ method, host: 'localhost:3000', origin: 'http://localhost:3000', port }),
      ).toEqual({ ok: true })
    }
  })

  it('rejects a missing or non-local host', () => {
    for (const host of [null, '', '192.168.1.5:3000', '0.0.0.0:3000', '127.0.0.1', 'localhost']) {
      expect(checkRequest({ method: 'GET', host, origin: null, port })).toMatchObject({ ok: false, status: 403 })
    }
  })

  it('rejects a DNS-rebinding host even with a matching Origin', () => {
    expect(
      checkRequest({ method: 'POST', host: 'evil.example:3000', origin: 'http://evil.example:3000', port }),
    ).toMatchObject({ ok: false, status: 403 })
    expect(
      checkRequest({ method: 'GET', host: 'localhost.evil.example:3000', origin: null, port }),
    ).toMatchObject({ ok: false, status: 403 })
  })

  it('rejects the wrong port', () => {
    expect(checkRequest({ method: 'GET', host: '127.0.0.1:3001', origin: null, port })).toMatchObject({
      ok: false,
      status: 403,
    })
  })

  it('rejects a state-changing request without an Origin', () => {
    const result = checkRequest({ method: 'POST', host: '127.0.0.1:3000', origin: null, port })
    expect(result).toMatchObject({ ok: false, status: 403 })
  })

  it('rejects a state-changing request with a foreign or mismatched Origin', () => {
    for (const origin of [
      'https://evil.example',
      'http://localhost:3000', // other local host name than the Host header
      'https://127.0.0.1:3000', // wrong scheme
      'http://127.0.0.1:3001', // wrong port
      'null',
    ]) {
      expect(
        checkRequest({ method: 'DELETE', host: '127.0.0.1:3000', origin, port }),
      ).toMatchObject({ ok: false, status: 403 })
    }
  })
})

describe('serverPort', () => {
  it('reads PORT and falls back to 3000', () => {
    expect(serverPort({ PORT: '4123' })).toBe(4123)
    expect(serverPort({})).toBe(3000)
    expect(serverPort({ PORT: 'abc' })).toBe(3000)
    expect(serverPort({ PORT: '70000' })).toBe(3000)
  })
})
