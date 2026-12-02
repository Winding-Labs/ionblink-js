// The inspector chunk: console lines and fetch/XHR requests as rrweb plugin events, masked, bounded and rate limited,
// never the SDK's own requests, never changing what the page's code sees; and the replay chunk's gate for it (both the
// site's remote config and the page's init options must allow each stream).
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { BURST, cleanUrl, frames, LINE, line, resetForTests, start, str, text } from '../src/inspect'
import type { ConsolePayload, NetworkPayload, RrwebEvent } from '../src/protocol'
import { start as startReplay } from '../src/replay'
import { scrub, seg } from '../src/scrub'
import type { InspectApi, InspectHandle, InspectStart, ReplayApi } from '../src/types'

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

// the page's own fetch and XHR, stood in for before the wrappers go in (they wrap whatever is there, once per page)
let answer: (url: string) => Promise<Response> = async () => new Response('{}', { status: 200 })
const pageFetch = (input: RequestInfo | URL): Promise<Response> => answer(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
let xhrStatus = 201
const quiet = { log: console.log, info: console.info, warn: console.warn, error: console.error }
beforeAll(() => {
  // the page's console prints nothing during these tests; the wrappers wrap these
  for (const k of ['log', 'info', 'warn', 'error'] as const) console[k] = () => {}
  window.fetch = pageFetch as typeof fetch
  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest) {
    Object.defineProperty(this, 'status', { configurable: true, get: () => xhrStatus })
    setTimeout(() => this.dispatchEvent(new Event(xhrStatus ? 'load' : 'error')) && this.dispatchEvent(new Event('loadend')), 1)
  }
})

afterAll(() => Object.assign(console, quiet))

let pushed: RrwebEvent[] = []
let reports: string[] = []
let h: InspectHandle | null = null
const api = (o: Partial<InspectApi> = {}): InspectApi => ({
  console: true,
  network: true,
  star: false,
  fresh: true,
  keep: [],
  push: (e) => void pushed.push(e),
  report: (w, e) => void reports.push(w + ': ' + String(e)),
  scrub,
  seg,
  ...o,
})
const go = (o: Partial<InspectApi> = {}) => (h = start(api(o)))
const lines = () => pushed.filter((e) => (e.data as { plugin: string }).plugin === 'rrweb/console@1').map((e) => (e.data as { payload: ConsolePayload }).payload)
const requests = () => pushed.filter((e) => (e.data as { plugin: string }).plugin === 'rrweb/network@1').flatMap((e) => (e.data as { payload: NetworkPayload }).payload.requests)
const all = () => JSON.stringify(pushed)

afterEach(() => {
  h?.stop()
  h = null
  resetForTests()
  pushed = []
  reports = []
  answer = async () => new Response('{}', { status: 200 })
})

describe('console', () => {
  test('log, info, warn and error become rrweb/console@1 events; the page still sees every call', () => {
    const seen: unknown[][] = []
    const orig = console.info
    go()
    // a wrapper added by the page after ours still runs ours
    const ours = console.info
    console.info = (...a: unknown[]) => {
      seen.push(a)
      ours.apply(console, a)
    }
    console.log('hello', 42, { a: 1 })
    console.info('info line')
    console.warn('careful')
    console.error(new TypeError('bad thing'))
    console.info = ours
    expect(seen).toEqual([['info line']])
    const l = lines()
    expect(l.map((x) => x.level)).toEqual(['log', 'info', 'warn', 'error'])
    expect(l[0]!.payload).toEqual(['"hello"', '42', '{"a":1}'])
    expect(l[3]!.payload).toEqual(['"TypeError: bad thing"'])
    expect(l[3]!.trace.length).toBeGreaterThan(0)
    expect(pushed[0]!.type).toBe(6)
    expect(typeof pushed[0]!.timestamp).toBe('number')
    expect(orig).toBeDefined()
  })

  test('masked: PII scrubbed, secret keys starred, DOM nodes by tag only, the SDK’s own lines skipped', () => {
    go()
    const div = document.createElement('div')
    div.textContent = 'Private account balance 1,234'
    console.log('user jane.doe@example.com paid with 4242 4242 4242 4242', { password: 'hunter2', apiKey: 'abc', token: 'xyz', author: 'Jo', nested: { cardNumber: '1' } }, div)
    console.log('[ionblink] sent 3 events')
    const l = lines()
    expect(l).toHaveLength(1)
    const out = l[0]!.payload.join(' ')
    expect(out).not.toContain('jane.doe')
    expect(out).not.toContain('4242')
    expect(out).not.toContain('hunter2')
    expect(out).not.toContain('"abc"')
    expect(out).not.toContain('xyz')
    expect(out).toContain('"author":"Jo"')
    expect(out).not.toContain('balance')
    expect(out).toContain('"<div>"')
    expect(out).toContain('********')
  })

  test('a line keeps LINE characters in all; deep, wide and circular objects stay bounded', () => {
    go()
    const deep: Record<string, unknown> = { a: { b: { c: { d: { e: 1 } } } } }
    const wide = Object.fromEntries(Array.from({ length: 50 }, (_, i) => ['k' + i, i]))
    const loop: Record<string, unknown> = { name: 'loop' }
    loop.self = loop
    console.log('x'.repeat(10_000), 'y'.repeat(10_000))
    console.log(deep, wide, loop, Array.from({ length: 100 }, (_, i) => i))
    const [long, objs] = lines()
    expect(long!.payload.join('').length).toBeLessThanOrEqual(LINE)
    expect(long!.payload[0]!.endsWith('…')).toBe(true)
    const o = objs!.payload
    expect(o[0]).toBe('{"a":{"b":{"c":"[Object]"}}}')
    expect(o[1]).toContain('"…":"30 more keys"')
    expect(o[2]).toBe('{"name":"loop","self":"[Circular]"}')
    expect(o[3]).toContain('"… 80 more"')
  })

  test('a flood is cut to the burst, then one line says how many were skipped', async () => {
    go()
    for (let i = 0; i < 500; i++) console.log('spam ' + i)
    expect(lines()).toHaveLength(BURST)
    await tick(1100)
    const last = lines().at(-1)!
    expect(last.level).toBe('warn')
    expect(last.payload[0]).toMatch(/^"\[ionblink\] \d+ console lines skipped: more than 20 a second"$/)
  })

  test('uncaught errors and unhandled rejections, with their frames and no query strings', () => {
    go()
    const err = new Error('boom')
    err.stack = 'Error: boom\n    at load (https://shop.example.com/app.js?token=abc123:10:5)\n    at main (https://shop.example.com/app.js?v=2:3:1)'
    window.dispatchEvent(new ErrorEvent('error', { error: err, message: 'boom' }))
    const rej = new Event('unhandledrejection') as Event & { reason: unknown }
    rej.reason = { code: 'E_FAIL', email: 'a@b.co' }
    window.dispatchEvent(rej)
    const [u, r] = lines()
    expect(u!.payload).toEqual(['"Uncaught"', '"Error: boom"']) // the SDK's word, then the page's
    expect(u!.trace).toEqual(['at load (https://shop.example.com/app.js:10:5)', 'at main (https://shop.example.com/app.js:3:1)'])
    expect(r!.payload).toEqual(['"Uncaught (in promise)"', '{"code":"E_FAIL","email":"********"}'])
  })

  test('stop() detaches: nothing more is recorded, and the page’s console still works', () => {
    go()
    console.log('one')
    h!.stop()
    h = null
    console.log('two')
    expect(lines()).toHaveLength(1)
  })

  test('console off: nothing recorded even though the wrapper is in', () => {
    go({ console: false })
    console.log('quiet')
    line('error', ['direct'])
    expect(lines()).toHaveLength(0)
  })
})

describe('network', () => {
  test('fetch: method, URL without query or fragment, status, times; the page gets the same promise', async () => {
    go()
    const p = fetch('/api/orders/123?secret=abc#frag', { method: 'post' })
    const res = await p
    expect(res.status).toBe(200)
    await tick(1700) // no timing entry here: it goes after its wait
    const [r] = requests()
    expect(r).toMatchObject({ url: 'https://shop.example.com/api/orders/123', method: 'POST', initiatorType: 'fetch', status: 200 })
    expect(r!.endTime!).toBeGreaterThanOrEqual(r!.startTime)
    expect(all()).not.toContain('secret')
    expect(all()).not.toContain('frag')
  })

  test('a failed fetch still rejects for the page, and is recorded as failed or aborted', async () => {
    go()
    answer = async () => {
      throw new TypeError('Failed to fetch')
    }
    await expect(fetch('https://other.example.org/x')).rejects.toThrow('Failed to fetch')
    answer = async () => {
      throw new DOMException('aborted', 'AbortError')
    }
    await expect(fetch('https://other.example.org/y')).rejects.toThrow('aborted')
    await tick(1700)
    expect(requests().map((r) => [r.url, r.status, r.error])).toEqual([
      ['https://other.example.org/x', 0, 'failed'],
      ['https://other.example.org/y', 0, 'aborted'],
    ])
  })

  test('the SDK’s own requests are never recorded (api.ionblink.com, the CDN, a first-party proxy at any path or host)', async () => {
    go()
    await fetch('https://api.ionblink.com/v1/batch?k=ib_pk_x')
    await fetch('https://cdn.ionblink.com/sdk/v1.js')
    await fetch('/ib/v1/config/ib_pk_x')
    await fetch('/ib/v1/batch?k=ib_pk_x&lane=replay&s=1')
    await fetch('https://t.shop.example.com/v1/batch?k=ib_pk_x&lane=events')
    await fetch('/ibex/ok')
    await fetch('/api/v1/batch?k=other')
    await tick(1700)
    expect(requests().map((r) => r.url)).toEqual(['https://shop.example.com/ibex/ok', 'https://shop.example.com/api/v1/batch'])
  })

  test('XHR: method, URL, status', async () => {
    go()
    const x = new XMLHttpRequest()
    x.open('GET', '/api/me?session=abc')
    x.send()
    await tick(1700)
    expect(requests()).toMatchObject([{ url: 'https://shop.example.com/api/me', method: 'GET', initiatorType: 'xmlhttprequest', status: 201 }])
  })

  test('network off: the wrappers pass through and record nothing', async () => {
    go({ network: false })
    await fetch('/api/quiet')
    await tick(1700)
    expect(requests()).toHaveLength(0)
  })

  test('stop() sends finished requests still waiting for their timings', async () => {
    go()
    await fetch('/api/late')
    await tick(10)
    h!.stop()
    h = null
    expect(requests().map((r) => r.url)).toEqual(['https://shop.example.com/api/late'])
  })
})

describe('masking helpers', () => {
  test('cleanUrl: origin and redacted path; keepParams kept with scrubbed values; other schemes by name', () => {
    expect(cleanUrl('https://u:p@shop.example.com/users/jane@example.com/orders/550e8400e29b41d4a716446655440000?x=1#y', [])).toBe('https://shop.example.com/users/:redacted/orders/:redacted')
    expect(cleanUrl('https://shop.example.com/search?q=shoes&page=2&email=a@b.co', ['page', 'email'])).toBe('https://shop.example.com/search?page=2&email=******')
    expect(cleanUrl('data:text/plain,hello', [])).toBe('data:')
    expect(cleanUrl('blob:https://shop.example.com/1234', [])).toBe('blob:')
  })
  test('text: every JSON-less value still reads; a throwing getter or Proxy never throws out', () => {
    expect(text(undefined, 100)).toBe('"undefined"')
    expect(text(Symbol('s'), 100)).toBe('"Symbol(s)"')
    expect(text(() => 1, 100)).toBe('"ƒ anonymous"')
    expect(text(new Map([[1, 2]]), 100)).toBe('"Map(1)"')
    const evil = Object.defineProperty({}, 'x', { enumerable: true, get: () => { throw new Error('no') } })
    expect(text(evil, 100)).toBe('{"x":"[unreadable]"}')
    const trap = new Proxy({}, { ownKeys: () => { throw new Error('trap') } })
    expect(text(trap, 100)).toBe('"[unreadable]"')
  })
  test('frames: V8 and Firefox/Safari frames, at most 10, scrubbed', () => {
    const st = 'Error: x\n' + Array.from({ length: 15 }, (_, i) => `    at f${i} (https://a.example.com/b.js?u=jane@example.com:1:${i})`).join('\n')
    const f = frames(st)
    expect(f).toHaveLength(10)
    expect(f.join()).not.toContain('jane')
    expect(frames('load@https://a.example.com/app.js:3:9\n@debugger eval code:1:1')).toEqual(['load@https://a.example.com/app.js:3:9', '@debugger eval code:1:1'])
  })
})

describe('the replay chunk starts the inspector only when the site and the page both allow it', () => {
  const run = async (cfg: ReturnType<ReplayApi['cfg']>, opts: ReplayApi['opts'], level: ReplayApi['level'] = 'inputs') => {
    let given: InspectApi | null = null
    let loads = 0
    const load = (): Promise<InspectStart> => {
      loads++
      return Promise.resolve((a: InspectApi) => {
        given = a
        return { stop: () => {} }
      })
    }
    const sent: RrwebEvent[][] = []
    const r = startReplay({ level, mask: [], block: [], send: (b) => void sent.push(b), every: () => 10, stop: () => {}, report: () => {}, cfg: () => cfg, opts, fresh: true }, load)
    await tick(5)
    if (typeof r !== 'string') r.stop()
    return { loads, given: given as InspectApi | null }
  }
  test('off by default; the site turns each on; the page can refuse each', async () => {
    expect((await run({ sample: 1 }, {})).loads).toBe(0)
    expect((await run(undefined, { console: true })).loads).toBe(0)
    const both = await run({ sample: 1, console: true, network: true }, { network: { keepParams: ['page', 7 as unknown as string] } })
    expect(both.given).toMatchObject({ console: true, network: true, keep: ['page'] })
    const refused = await run({ sample: 1, console: true, network: true }, { console: false })
    expect(refused.given).toMatchObject({ console: false, network: true })
    expect((await run({ sample: 1, console: true }, { console: false })).loads).toBe(0)
    // remote config passes them as sent: anything but true is off
    for (const v of ['true', 1, {}, [], null]) expect((await run({ sample: 1, console: v as unknown as boolean, network: v as unknown as boolean }, {})).loads).toBe(0)
  })
  test('the site’s switch is read again on every line: a config that arrives later turns capture off', async () => {
    let cfg: ReturnType<ReplayApi['cfg']> = { sample: 1, console: true, network: true }
    let given: InspectApi | null = null
    const r = startReplay(
      { level: 'inputs', mask: [], block: [], send: () => {}, every: () => 10, stop: () => {}, report: () => {}, cfg: () => cfg, opts: {}, fresh: true },
      () => Promise.resolve((a: InspectApi) => ((given = a), { stop: () => {} })),
    )
    await tick(5)
    expect(given).toMatchObject({ console: true, network: true, star: false, fresh: true })
    cfg = { sample: 1, console: false }
    expect(given).toMatchObject({ console: false, network: false })
    if (typeof r !== 'string') r.stop()
  })
  test('at the `text` mask level the inspector stars the page’s text', async () => {
    expect((await run({ sample: 1, console: true }, {}, 'text')).given).toMatchObject({ star: true })
    expect((await run({ sample: 1, console: true }, {}, 'controls')).given).toMatchObject({ star: false })
  })
})

describe('the 2026-12-01 security review of the console and network capture', () => {
  test('authorization headers, session ids and csrf tokens are starred, under their key or as a string', () => {
    go({ network: false })
    console.log({ headers: { Authorization: 'Basic dXNlcjpodW50ZXIy', 'X-CSRF-Token': 'abc123', sid: 's1', 'connect.sid': 's2', PHPSESSID: 's3' } })
    console.log('calling with', 'Bearer abc.def-ghi_jkl', 'and Basic dXNlcjpodW50ZXIy+/==')
    console.log({ author: 'Jane Austen', authors: ['A'], inside: 'kept' })
    const t = all()
    for (const leak of ['dXNlcjpodW50ZXIy', 'abc123', '"s1"', '"s2"', '"s3"', 'abc.def-ghi_jkl']) expect(t).not.toContain(leak)
    expect(t).toContain('Jane Austen')
    expect(t).toContain('kept')
  })
  test('strings are masked raw, before they are cut or JSON-escaped', () => {
    go({ network: false })
    console.log('card 4111\t1111\t1111\t1111')
    console.log('call +1\n415\n555\n2671')
    console.log({ note: 'x'.repeat(290) + ' jane.doe@example.com' })
    console.log('y'.repeat(LINE - 20) + ' jane.doe@example.com')
    const t = all()
    for (const leak of ['4111', '2671', 'jane', 'exampl']) expect(t).not.toContain(leak)
  })
  test('URLs in a line lose their query and fragment', () => {
    go({ network: false })
    console.log('redirecting to https://shop.example.com/cb?code=abc123&state=x#access_token=tok')
    console.log({ href: 'https://shop.example.com/reset?token=zz9' })
    const t = all()
    expect(t).toContain('https://shop.example.com/cb')
    for (const leak of ['abc123', 'access_token', 'zz9']) expect(t).not.toContain(leak)
  })
  test('only plain objects are opened: a framework event never carries an input’s value out', () => {
    go({ network: false })
    class SyntheticEvent {
      _targetInst = { pendingProps: { type: 'password', value: 'hunter2-secret' } }
      target = { value: 'hunter2-secret' }
    }
    console.log(new SyntheticEvent())
    console.log({ e: new SyntheticEvent(), at: location })
    const t = all()
    expect(t).not.toContain('hunter2')
    expect(t).toContain('[SyntheticEvent]')
    expect(t).toContain('[Location]')
  })
  test('a typed array is its length: logging millions of pixels doesn’t freeze the page', () => {
    const t0 = performance.now()
    expect(text(new Uint8Array(5e6), 100)).toBe('"Uint8Array(5000000)"')
    expect(text({ px: new Float32Array(3) }, 100)).toBe('{"px":"Float32Array(3)"}')
    expect(performance.now() - t0).toBeLessThan(50)
  })
  test('at the `text` mask level the page’s text is starred; the SDK’s own words are not', () => {
    go({ network: false, star: true })
    console.log('Hello Jane', { plan: 'team' })
    window.dispatchEvent(new ErrorEvent('error', { error: new TypeError('Jane is not allowed'), message: 'x' }))
    const t = all()
    expect(t).not.toContain('Jane')
    expect(t).not.toContain('team')
    expect(lines()[1]!.payload[0]).toBe('"Uncaught"')
    expect(str('ab cd', 10)).toBe('** **')
  })
  test('a reused XHR gets its listeners once: each request ends once', async () => {
    go({ console: false })
    const x = new XMLHttpRequest()
    for (let i = 0; i < 5; i++) {
      x.open('GET', '/api/poll')
      x.send()
      await tick(5)
    }
    await tick(1600)
    expect(requests().filter((r) => r.url.endsWith('/api/poll'))).toHaveLength(5)
  })
  test('the buffer of earlier requests is read only when the recording didn’t wait for consent', () => {
    go({ console: false, fresh: false })
    expect(requests().filter((r) => r.isInitial)).toHaveLength(0)
  })
  test('the SDK’s own batches are skipped whatever the key looks like; a long URL is matched in linear time', async () => {
    go({ console: false })
    await fetch('https://first.example.com/ib/v1/batch?k=not-a-pk&lane=replay')
    await fetch('https://first.example.com/ib/v1/config/ib_pk_abc')
    const long = 'https://shop.example.com/' + '/v1/batch?k=&'.repeat(5000)
    const t0 = performance.now()
    await fetch(long)
    expect(performance.now() - t0).toBeLessThan(50)
    await tick(1600)
    expect(requests().map((r) => r.url).filter((u) => u.includes('first.example.com'))).toEqual([])
  })
  test('a failed fetch nobody handles still reaches the page’s unhandledrejection', async () => {
    go({ console: false })
    const boom = new TypeError('Failed to fetch')
    let inner: Promise<Response> | null = null
    answer = () => (inner = Promise.reject(boom))
    const p = fetch('/api/down')
    // the page's promise is not the one the inspector handled (left alone, it rejects unhandled), and fails the same way
    expect(p).not.toBe(inner!)
    let caught: unknown = null
    await p.catch((e) => (caught = e))
    expect(caught).toBe(boom)
  })
  test('frames: the fragment goes, an @ in text is no frame, and many @ stay fast', () => {
    expect(frames('at inline (https://shop.example.com/cb#access_token=tok:1:2)').join()).not.toContain('access_token')
    expect(frames('nope@ just text')).toEqual([])
    const t0 = performance.now()
    frames('@'.repeat(8000))
    expect(performance.now() - t0).toBeLessThan(10)
  })
})
