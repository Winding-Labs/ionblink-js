import { describe, expect, spyOn, test } from 'bun:test'
import { IDLE_MS, MAX_MS, backoff } from '../src/client'
import type { BasicBeacon, MobileBatch } from '../src/protocol'
import { FakeKV, names, phone, ticks } from './fake'

const body = (r: { body: unknown }) => r.body as MobileBatch

describe('batching', () => {
  test('coalesces events (20 per request) with the key header, JSON and the envelope', async () => {
    const p = phone()
    await p.settle()
    expect(p.c.state().mode).toBe('replay')
    // the first batch: install and cold open, sent as soon as the mode settles
    expect(names(p.batches())).toEqual(['$app_install', '$app_open'])
    for (let i = 0; i < 25; i++) p.c.event('step', { i })
    await ticks()
    expect(p.batches().length).toBe(2)
    const b = p.batches()[1]!
    expect(b.url).toBe('https://api.ionblink.com/v1/batch')
    expect(b.headers['X-IonBlink-Key']).toBe('ib_pk_test')
    expect(b.headers['Content-Type']).toBe('application/json')
    expect(body(b).events.length).toBe(20)
    await p.c.flush()
    expect(p.batches().length).toBe(3)
    const all = p.batches().map(body)
    expect(all.map((x) => x.seq)).toEqual([0, 1, 2])
    expect(new Set(all.map((x) => x.anon)).size).toBe(1)
    expect(all[0]!.sdk).toEqual({ name: 'ionblink-react-native', v: '0.1.2' })
    expect(all[0]!.context!.app.version).toBe('1.2.0')
    expect(all[0]!.context!.replay).toEqual({ on: false, off_reason: 'unsupported' })
    expect(all[1]!.context).toBeUndefined() // context only on the first batch and when it changes
    expect(all[0]!.anon).toBe(p.c.ids()!.anon)
  })

  test('the 5 s timer sends what is waiting; the server flush_s stretches it', async () => {
    const p = phone()
    await p.settle()
    const n = p.batches().length
    p.answer = () => ({ status: 202, body: JSON.stringify({ flush_s: 20 }) })
    p.c.event('a')
    await p.advance(4900)
    expect(p.batches().length).toBe(n)
    await p.advance(100)
    expect(p.batches().length).toBe(n + 1)
    p.c.event('b')
    await p.advance(19000)
    expect(p.batches().length).toBe(n + 1)
    await p.advance(1000)
    expect(p.batches().length).toBe(n + 2)
  })

  test('gzip when the runtime has it', async () => {
    const p = phone({ gzip: true })
    await p.settle()
    for (let i = 0; i < 20; i++) p.c.event('step', { text: 'some words to make the batch longer than a kilobyte' })
    await ticks()
    const last = p.batches().at(-1)!
    expect(last.headers['Content-Encoding']).toBe('gzip')
    expect(body(last).events.length).toBe(20)
  })

  test('no request is over 60 KB: a big batch is split before sending', async () => {
    const p = phone()
    await p.settle()
    const words = 'abcdefghij'.repeat(90) // 900 characters, no digits (not a token)
    for (let i = 0; i < 20; i++) p.c.event('big', { a: words, b: words, c: words, d: words, e: words, f: words, g: words, h: words })
    await p.c.flush()
    const big = p.batches().filter((r) => names([r]).includes('big'))
    expect(big.length).toBeGreaterThan(2)
    for (const r of big) expect(r.bytes).toBeLessThanOrEqual(60 * 1024)
    expect(big.reduce((s, r) => s + body(r).events.length, 0)).toBe(20)
    expect(new Set(big.map((r) => body(r).batch)).size).toBe(big.length)
  })
})

describe('delivery', () => {
  test('5xx retries the same batch with backoff; Retry-After wins', async () => {
    const p = phone()
    await p.settle()
    let fail = 2
    p.answer = () => (fail-- > 0 ? { status: 503, retryAfter: fail === 1 ? 10 : undefined } : 202)
    p.c.event('x')
    await p.c.flush()
    const first = p.batches().at(-1)!
    expect(p.batches().filter((r) => body(r).batch === body(first).batch).length).toBe(1)
    await p.advance(9000)
    expect(p.batches().filter((r) => body(r).batch === body(first).batch).length).toBe(1)
    await p.advance(1000) // Retry-After: 10
    expect(p.batches().filter((r) => body(r).batch === body(first).batch).length).toBe(2)
    await p.advance(2000) // then backoff(2) = 2 s at random 0.5
    expect(p.batches().filter((r) => body(r).batch === body(first).batch).length).toBe(3)
    expect(backoff(1, undefined, () => 0.5)).toBe(1000)
    expect(backoff(20, undefined, () => 1)).toBe(375000)
  })

  test('413 splits, 400 drops, 401 stops and keeps nothing', async () => {
    const p = phone()
    await p.settle()
    p.answer = (r) => (body(r).events.length > 2 ? 413 : 202)
    for (let i = 0; i < 6; i++) p.c.event('e' + i)
    await p.c.flush()
    const ok = p.batches().filter((r) => body(r).events.length <= 2 && names([r]).some((n) => n.startsWith('e')))
    expect(ok.flatMap((r) => names([r]))).toEqual(['e0', 'e1', 'e2', 'e3', 'e4', 'e5']) // all delivered once, in order

    p.answer = () => 400
    p.c.event('dropped')
    await p.c.flush()
    p.answer = () => 202
    p.c.event('after')
    await p.c.flush()
    expect(names(p.batches().slice(-1))).toEqual(['after'])

    p.answer = () => 401
    p.c.event('unauthorized')
    await p.c.flush()
    const n = p.batches().length
    p.answer = () => 202
    p.c.event('never')
    await p.c.flush()
    await p.advance(600000)
    expect(p.batches().length).toBe(n)
  })

  test('offline batches survive an app restart', async () => {
    const kv = new FakeKV()
    const a = phone({ kv })
    await a.settle()
    a.answer = () => 'network'
    a.c.event('offline_event')
    await a.c.flush()
    a.c.appState('background') // writes the queue at once
    await ticks()
    const lost = a.batches().find((r) => names([r]).includes('offline_event'))!
    const b = phone({ kv, start: a.t.now + 60000 })
    await b.settle()
    const again = b.batches().find((r) => names([r]).includes('offline_event'))
    expect(again).toBeDefined()
    expect(body(again!).batch).toBe(body(lost).batch) // the same id: ingest dedupes
    expect(names(b.batches())).not.toContain('$app_install') // a known install
  })

  test('a batch delivered in the background is not sent again after the app is killed (timers paused there)', async () => {
    const kv = new FakeKV()
    const a = phone({ kv })
    await a.settle()
    a.c.event('before_background')
    a.c.appState('background') // cut, write the queue at once, send
    await ticks()
    const sent = a.batches().find((r) => names([r]).includes('before_background'))!
    expect(sent).toBeDefined()
    // no a.advance(): Android pauses JS timers in the background, so a debounced write never runs before the kill
    const b = phone({ kv, start: a.t.now + 60000 })
    await b.settle()
    expect(b.batches().map((r) => body(r).batch)).not.toContain(body(sent).batch)
  })

  test('seq stays unique in a session across a kill in the foreground', async () => {
    const kv = new FakeKV()
    const a = phone({ kv })
    await a.settle()
    a.c.event('first_run')
    await a.advance(5000) // the flush timer sends it; then the app is killed without going to the background
    const before = a.batches().map((r) => body(r))
    const b = phone({ kv, start: a.t.now + 1000 })
    await b.settle()
    b.c.event('second_run')
    await b.c.flush()
    const after = b.batches().map((r) => body(r))
    expect(after[0]!.session).toBe(before[0]!.session) // within 30 minutes: the same session
    const seqs = [...before, ...after].map((x) => x.seq)
    expect(new Set(seqs).size).toBe(seqs.length)
  })
})

describe('sessions and lifecycle', () => {
  test('30 minutes in the background starts a new session; less keeps it', async () => {
    const p = phone()
    await p.settle()
    const s1 = p.c.ids()!.session
    p.c.appState('background')
    await p.advance(10 * 60 * 1000)
    p.c.appState('active')
    expect(p.c.ids()!.session).toBe(s1)
    p.c.appState('background')
    await p.advance(IDLE_MS)
    p.c.appState('active')
    const s2 = p.c.ids()!.session
    expect(s2).not.toBe(s1)
    await p.c.flush()
    const bg = p.batches().flatMap((r) => body(r).events).find((e) => e.e === '$app_background')!
    expect(typeof (bg.p as { fg_ms: number }).fg_ms).toBe('number')
    const reopen = p.batches().filter((r) => body(r).session === s2)
    expect(names(reopen)).toContain('$app_open')
    expect(body(reopen[0]!).seq).toBe(0)
    expect(body(reopen[0]!).context).toBeDefined() // a new session sends its context again
    expect(p.c.ids()!.anon).toBe(body(p.batches()[0]!).anon) // the anonymous id stays
  })

  test('a session ends after 24 hours even when active', async () => {
    const p = phone()
    await p.settle()
    const s1 = p.c.ids()!.session
    for (let h = 0; h < 24; h++) {
      await p.advance(60 * 60 * 1000)
      p.c.event('tick')
    }
    expect(p.c.ids()!.session).not.toBe(s1)
    expect(MAX_MS).toBe(24 * 60 * 60 * 1000)
  })

  test('reset: new anonymous id and session; set with a new id resets first; set flushes at once', async () => {
    const p = phone()
    await p.settle()
    const before = p.c.ids()!
    p.c.identify('user_1', { plan: 'pro' })
    await ticks()
    const setBatch = p.batches().at(-1)!
    expect(names([setBatch])).toEqual(['$set'])
    expect(body(setBatch).person).toBe('user_1')
    p.c.identify('user_2')
    await ticks()
    const now = p.c.ids()!
    expect(now.person).toBe('user_2')
    expect(now.anon).not.toBe(before.anon)
    expect(now.session).not.toBe(before.session)
    p.c.reset()
    expect(p.c.ids()!.person).toBeUndefined()
  })

  test('screens: one $screen per change with where it came from', async () => {
    const p = phone()
    await p.settle()
    p.c.screen('/')
    p.c.screen('/')
    p.c.screen('/person/[id]')
    await p.c.flush()
    const ev = p.batches().flatMap((r) => body(r).events).filter((e) => e.e === '$screen')
    expect(ev.map((e) => e.p)).toEqual([{ name: '/' }, { name: '/person/[id]', from: '/' }])
  })
})

describe('consent and basic mode', () => {
  test('requireConsent: basic stores nothing, sends no ids, one beacon per screen with counts', async () => {
    const kv = new FakeKV()
    const p = phone({ kv, options: { requireConsent: true } })
    await p.settle()
    expect(p.c.state().mode).toBe('basic')
    p.c.screen('/home')
    p.c.event('signup_started')
    p.c.event('signup_started')
    p.c.identify('user_9', { email: 'jane@example.com' })
    p.c.tap(10, 10, 0, 80)
    p.c.screen('/pricing')
    p.c.appState('background')
    await p.advance(60000)
    expect(kv.sets).toEqual([])
    expect(kv.gets.every((k) => k.startsWith('ib_c_'))).toBe(true) // only the consent choice is read
    expect(p.batches()).toEqual([])
    expect(p.c.ids()).toBeUndefined()
    const bs = p.beacons().map((r) => r.body as BasicBeacon & Record<string, unknown>)
    expect(bs.map((b) => [b.page, b.view])).toEqual([['/home', 1], ['/pricing', 1]])
    expect(bs[0]!.names).toEqual({ signup_started: 2, $tap: 1 })
    expect(p.beacons()[0]!.url).toBe('https://api.ionblink.com/v1/batch?k=ib_pk_test&lane=basic')
    for (const b of bs) for (const k of ['anon', 'session', 'person', 'events', 'context']) expect(k in b).toBe(false)
    expect(JSON.stringify(p.reqs)).not.toContain('jane@example.com')
    expect(JSON.stringify(p.reqs)).not.toContain('user_9')
  })

  test('an opt-in region (remote config) is basic until consent; consent sends what was held', async () => {
    const kv = new FakeKV()
    const p = phone({ kv, tz: 'Europe/Berlin', config: { region_requires_consent: true, replay: { sample: 0 }, kill: false } })
    await p.settle()
    expect(p.c.state().mode).toBe('basic')
    p.c.event('pricing_viewed')
    expect(kv.sets).toEqual([])
    p.c.consent({ analytics: true })
    await p.settle()
    expect(p.c.state().mode).toBe('full')
    await p.c.flush()
    const n = names(p.batches())
    expect(n).toContain('pricing_viewed')
    expect(n).toContain('$consent')
    expect(kv.sets.some((k) => k.startsWith('ib_id_'))).toBe(true)
  })

  test('nothing is stored or sent before the config answers; a time zone guess decides if it never does', async () => {
    const kv = new FakeKV()
    const p = phone({ kv, tz: 'Europe/Paris', config: 'hang' })
    await p.settle()
    p.c.event('early')
    expect(kv.sets).toEqual([])
    expect(p.c.state().mode).toBe('off')
    expect(p.reqs.filter((r) => r.method === 'POST')).toEqual([])
    await p.advance(3000)
    expect(p.c.state().mode).toBe('basic') // no answer in 3 s: the zone guess says opt-in
    expect(kv.sets).toEqual([])
    // a US zone with an unreachable config starts full
    const us = phone({ tz: 'America/Chicago', config: null })
    await us.settle()
    expect(us.c.state().mode).toBe('replay')
  })

  test('through a proxy (any apiHost) the server can raise the time zone guess but never lower it', async () => {
    const no = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    // the proxy's country says no consent, but the phone's zone is in the EU: still asks
    const eu = phone({ tz: 'Europe/Berlin', config: no, options: { apiHost: 'https://example.com/ib' } })
    await eu.settle()
    expect(eu.c.state().mode).toBe('basic')
    expect(eu.urls[0]).toBe('https://example.com/ib/v1/config/ib_pk_test')
    // straight to IonBlink, the server's answer (the phone's own IP) wins
    const direct = phone({ tz: 'Europe/Berlin', config: no })
    await direct.settle()
    expect(direct.c.state().mode).toBe('replay')
    const same = phone({ tz: 'Europe/Berlin', config: no, options: { apiHost: 'https://api.ionblink.com/' } })
    await same.settle()
    expect(same.c.state().mode).toBe('replay')
    // a proxied US zone: the server's no stands; the server's yes raises a US zone's guess
    const us = phone({ tz: 'America/Chicago', config: no, options: { apiHost: 'https://example.com/ib' } })
    await us.settle()
    expect(us.c.state().mode).toBe('replay')
    const yes = phone({ tz: 'America/Chicago', config: { ...no, region_requires_consent: true }, options: { apiHost: 'https://example.com/ib' } })
    await yes.settle()
    expect(yes.c.state().mode).toBe('basic')
  })

  test('headers() carries the ids for your API to bind the session, and nothing without them', async () => {
    const p = phone()
    await p.settle()
    const ids = p.c.ids()!
    expect(p.c.headers()).toEqual({ 'x-ionblink-anon': ids.anon, 'x-ionblink-session': ids.session })
    p.c.consent({ analytics: false })
    await p.settle()
    expect(p.c.headers()).toEqual({})
  })

  test('the ids come from crypto.getRandomValues when the runtime has it', async () => {
    const counting = ((a: Uint8Array) => {
      for (let i = 0; i < a.length; i++) a[i] = i
      return a
    }) as typeof crypto.getRandomValues
    const spy = spyOn(crypto, 'getRandomValues').mockImplementation(counting)
    try {
      const p = phone() // its env.random is a constant 0.5, which would make every byte 0x80
      await p.settle()
      expect(spy).toHaveBeenCalled()
      expect(p.c.ids()!.anon).toBe('00010203-0405-4607-8809-0a0b0c0d0e0f')
      expect(p.c.headers()['x-ionblink-anon']).toBe('00010203-0405-4607-8809-0a0b0c0d0e0f')
    } finally {
      spy.mockRestore()
    }
  })

  test('withdrawal purges the queue, deletes storage, and sends only the $consent', async () => {
    const kv = new FakeKV()
    const p = phone({ kv })
    await p.settle()
    const anon = p.c.ids()!.anon
    p.answer = () => 'network'
    p.c.event('queued_never_sent')
    await p.c.flush()
    p.answer = () => 202
    p.c.consent({ analytics: false })
    await p.settle()
    await p.advance(600000)
    expect(p.c.state().mode).toBe('basic')
    expect(p.c.ids()).toBeUndefined()
    expect(kv.removes.some((k) => k.startsWith('ib_id_'))).toBe(true)
    expect(kv.removes.some((k) => k.startsWith('ib_q_'))).toBe(true)
    expect([...kv.map.keys()].every((k) => k.startsWith('ib_c_'))).toBe(true)
    const after = p.batches().filter((r) => names([r]).includes('$consent'))
    expect(after.length).toBe(1)
    expect(body(after[0]!).anon).toBe(anon)
    expect(names(p.batches().filter((r) => p.batches().indexOf(r) > p.batches().indexOf(after[0]!)))).not.toContain('queued_never_sent')
  })

  test('the kill switch turns everything off', async () => {
    const p = phone({ config: { region_requires_consent: false, replay: { sample: 0 }, kill: [{ sdk: 'ionblink-react-native', versions: ['0.1.*'], what: 'all' }] } })
    await p.settle()
    expect(p.c.state().mode).toBe('off')
    p.c.event('x')
    await p.c.flush()
    expect(p.reqs.filter((r) => r.method === 'POST')).toEqual([])
  })
})

describe('privacy and robustness', () => {
  test('errors and event props are scrubbed of emails, cards and phones', async () => {
    const p = phone()
    await p.settle()
    p.c.error(new TypeError('checkout failed for jane.doe@example.com with 4242 4242 4242 4242'), false)
    p.c.event('contact', { note: 'call +1 415 555 0134 or mail jane.doe@example.com' })
    await p.c.flush()
    const json = JSON.stringify(p.batches().map((r) => r.body))
    for (const s of ['jane.doe@example.com', '4242 4242 4242 4242', '415 555 0134']) expect(json).not.toContain(s)
    expect(names(p.batches())).toContain('$error')
  })

  test('a throwing beforeSend keeps the event and is reported once as $sdk_error', async () => {
    const p = phone({
      options: {
        beforeSend: () => {
          throw new Error('app bug')
        },
      },
    })
    await p.settle()
    expect(() => p.c.event('a')).not.toThrow()
    p.c.event('b')
    await p.c.flush()
    const n = names(p.batches())
    expect(n.filter((e) => e === 'a' || e === 'b').length).toBe(2)
    expect(n.filter((e) => e === '$sdk_error').length).toBe(1)
  })

  test('taps: $tap, $rage_tap, and robot tap shapes in context.automation', async () => {
    const p = phone()
    await p.settle()
    p.c.screen('/checkout')
    let t = 1000
    for (let i = 0; i < 3; i++, t += 200) p.c.tap(100, 200, t, t) // zero-hold taps on one spot: adb `input tap`
    for (let i = 0; i < 6; i++, t += 700) p.c.tap(50 + i * 40, 300, t, t + 100) // 100 ms holds: UiAutomator
    await p.c.flush()
    const ev = p.batches().flatMap((r) => body(r).events)
    expect(ev.filter((e) => e.e === '$tap').length).toBe(9)
    expect(ev.find((e) => e.e === '$rage_tap')!.p).toEqual({ n: 3, x: 100, y: 200, screen: '/checkout' })
    const ctx = p.batches().map((r) => body(r).context).filter(Boolean).at(-1)!
    expect(ctx.automation!.taps).toMatchObject({ n: 9, zero_hold: 3, hold_100ms: 6, same_spot: 2 })
    expect(typeof ctx.automation!.taps!.gap_cv).toBe('number')
  })

  test('events before init wait in memory and go out once the mode allows', async () => {
    const p = phone({ options: { storage: null } })
    await p.settle()
    p.c.event('later')
    await p.c.flush()
    expect(names(p.batches())).toContain('later')
    expect(names(p.batches())).not.toContain('$app_install') // without storage an install can't be told apart
  })
})

describe('security', () => {
  test('a secret key (ib_sk_) or any other non-site key is refused: an app bundle is public, so nothing is sent', async () => {
    for (const key of ['ib_sk_' + 'a'.repeat(40), 'ib_ak_' + 'a'.repeat(40), 'sk_live_abc', ' ib_pk_test']) {
      const p = phone({ key })
      await p.settle()
      p.c.event('a')
      await p.c.flush()
      await p.advance(10000)
      expect([key, p.urls]).toEqual([key, []]) // never in a header, a ?k= or a /v1/config/ path
      expect(p.c.state().mode).toBe('off')
    }
  })

  test('apiHost: https only (http only for localhost and the Android emulator), since events carry people', async () => {
    for (const apiHost of ['http://api.ionblink.com', 'http://192.168.1.5:8787', 'ftp://x.example', 'api.ionblink.com']) {
      const p = phone({ options: { apiHost } })
      await p.settle()
      p.c.event('a')
      await p.c.flush()
      expect([apiHost, p.urls]).toEqual([apiHost, []])
    }
    for (const [apiHost, base] of [
      ['https://example.com/ib/', 'https://example.com/ib'],
      ['http://localhost:8787', 'http://localhost:8787'],
      ['http://10.0.2.2:8787', 'http://10.0.2.2:8787'],
    ] as const) {
      const p = phone({ options: { apiHost } })
      await p.settle()
      expect(p.batches()[0]!.url).toBe(base + '/v1/batch')
    }
  })

  test('screen names lose query strings, fragments and segments that hold values: ids, emails, tokens, names', async () => {
    const p = phone()
    await p.settle()
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlMTIz'
    const screens: [string, string][] = [
      ['/person/[id]', '/person/[id]'], // a route pattern stays
      ['/reset-password/' + jwt, '/reset-password/:id'], // over 32 characters
      ['myapp://login?token=abc123secret#frag', 'myapp://login'],
      ['/u/ada@example.com/settings', '/u/:id/settings'], // an @
      ['/order/018f3a7e-9b1c-7d2e-8f00-1a2b3c4d5e6f', '/order/:id'], // 3 digits in a row
      ['/product/12345/reviews', '/product/:id/reviews'],
      ['/team/Jane Doe', '/team/:id'], // whitespace
      ['/team/Jane%20Doe/edit', '/team/:id/edit'], // whitespace, once decoded
      ['/a/' + 'x'.repeat(33), '/a/:id'],
      ['/a/' + 'x'.repeat(32), '/a/' + 'x'.repeat(32)],
      ['/v2/ab12/settings', '/v2/ab12/settings'], // two digits in a row: a route
      ['/callback/access_token=abc', '/callback/:redacted'], // key=value: scrub.ts seg
      ['Home Screen', 'Home Screen'], // a bare route name is the app's own label
    ]
    for (const [raw] of screens) p.c.screen(raw)
    p.c.tap(10, 10, 0, 80)
    await p.c.flush()
    const ev = p.batches().flatMap((r) => body(r).events)
    expect(ev.filter((e) => e.e === '$screen').map((e) => (e.p as { name: string }).name)).toEqual(screens.map(([, want]) => want))
    expect(ev.find((e) => e.e === '$tap')!.p).toEqual({ x: 10, y: 10, screen: 'Home Screen' })
    for (const s of ['abc123secret', jwt, 'ada@example.com', '12345', 'Jane']) expect(JSON.stringify(ev)).not.toContain(s)
  })
})
