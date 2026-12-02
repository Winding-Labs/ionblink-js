// ionblink-js/proxy: the first-party route never forwards the site's cookies or Authorization, never hands back a
// cookie, reaches only /v1/* and /sdk/*, and refuses what ingest would never accept.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { clientGeo, MAX_BODY, proxy } from '../src/proxy'

interface Up {
  url: string
  method: string
  headers: Headers
  body?: ArrayBuffer
}
let up: Up[] = []
const g = globalThis as Record<string, unknown>
const saved = { fetch: g.fetch, Request: g.Request, Response: g.Response, Headers: g.Headers }

beforeEach(() => {
  up = []
  Object.assign(g, g.__serverFetch) // the runtime's Request, Response and Headers (see setup.ts)
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    up.push({ url: String(url), method: String(init.method), headers: new Headers(init.headers), body: init.body as ArrayBuffer | undefined })
    return new Response('{"ok":true}', { status: 202, headers: { 'set-cookie': 'track=1; Domain=.example.com', 'content-type': 'application/json' } })
  }) as typeof fetch
})
afterEach(() => {
  Object.assign(g, saved)
})

const site = 'https://shop.example.com'

describe('proxy', () => {
  test('forwards a batch without the site cookies or Authorization, and strips Set-Cookie from the answer', async () => {
    const req = new Request(site + '/ib/v1/batch?k=ib_pk_aaaaaaaaaaaaaaaaaaaaaaaa&lane=events', {
        method: 'POST',
        body: '{"v":1}',
        headers: {
          cookie: 'session=SITE_SESSION_SECRET',
          authorization: 'Bearer SITE_TOKEN',
          origin: site,
          'content-type': 'text/plain',
          'cf-connecting-ip': '203.0.113.7',
          'x-ib-origin': 'https://spoofed.example', // only the proxy sets this
        },
      })
    // a server's Request keeps Cookie and Authorization (a browser's would drop them): the test must see them arrive
    expect(req.headers.get('cookie')).toBe('session=SITE_SESSION_SECRET')
    expect(req.headers.get('authorization')).toBe('Bearer SITE_TOKEN')
    const res = await proxy(req, { path: '/ib' })
    expect(res.status).toBe(202)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(up.length).toBe(1)
    const u = up[0]!
    expect(u.url).toBe('https://api.ionblink.com/v1/batch?k=ib_pk_aaaaaaaaaaaaaaaaaaaaaaaa&lane=events')
    expect(u.headers.get('cookie')).toBeNull()
    expect(u.headers.get('authorization')).toBeNull()
    expect(u.headers.get('x-ib-origin')).toBe(site)
    expect(u.headers.get('x-ib-client-ip')).toBe('203.0.113.7')
    expect(JSON.stringify([...u.headers])).not.toMatch(/SITE_SESSION_SECRET|SITE_TOKEN|spoofed/)
  })

  test('the script goes to the CDN; other paths 404 without a request', async () => {
    await proxy(new Request(site + '/ib/sdk/v1.js', { headers: { cookie: 'session=SITE_SESSION_SECRET' } }), { path: '/ib' })
    expect(up[0]!.url).toBe('https://cdn.ionblink.com/sdk/v1.js')
    expect(up[0]!.headers.get('cookie')).toBeNull()
    for (const p of ['/ib/admin', '/ib/v2/batch', '/ibx/v1/batch', '/other/v1/batch']) expect((await proxy(new Request(site + p), { path: '/ib' })).status).toBe(404)
    expect(up.length).toBe(1)
  })

  test('only the methods the SDK uses, and no body bigger than ingest takes', async () => {
    for (const method of ['PUT', 'DELETE', 'PATCH']) {
      const res = await proxy(new Request(site + '/ib/v1/batch', { method, body: 'x' }), { path: '/ib' })
      expect(res.status).toBe(405)
    }
    const big = await proxy(new Request(site + '/ib/v1/batch', { method: 'POST', body: new Uint8Array(MAX_BODY + 1) }), { path: '/ib' })
    expect(big.status).toBe(413)
    expect(up.length).toBe(0)
  })

  test("forwards the visitor's country and region from the platform, so consent follows the visitor, not the proxy", async () => {
    const config = (headers: Record<string, string>) => proxy(new Request(site + '/ib/v1/config/ib_pk_aaaaaaaaaaaaaaaaaaaaaaaa', { headers }), { path: '/ib' })
    await config({ 'x-vercel-ip-country': 'fr', 'x-vercel-ip-country-region': 'IDF' })
    await config({ 'cf-ipcountry': 'CA', 'cf-region-code': 'QC' })
    await config({ 'x-nf-geo': btoa(JSON.stringify({ country: { code: 'RE' }, subdivision: { code: '974' } })) })
    await config({})
    await config({ 'x-vercel-ip-country': 'XYZ', 'x-vercel-ip-country-region': 'ignored' })
    expect(up.map((u) => [u.headers.get('x-ib-client-country'), u.headers.get('x-ib-client-region')])).toEqual([
      ['FR', 'IDF'],
      ['CA', 'QC'],
      ['RE', '974'],
      [null, null], // no platform geo: IonBlink asks every visitor
      [null, null],
    ])
    // in a Cloudflare Worker, request.cf is the runtime's own answer
    const req = new Request(site + '/ib/v1/config/k')
    Object.defineProperty(req, 'cf', { value: { country: 'DE', regionCode: 'BE' } })
    expect(clientGeo(req)).toEqual({ country: 'DE', region: 'BE' })
    expect(clientGeo(new Request(site, { headers: { 'x-nf-geo': 'not base64 json' } }))).toEqual({ country: '', region: '' })
  })
})
