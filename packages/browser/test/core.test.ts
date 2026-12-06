// The core end to end in a DOM: basic mode stores and identifies nothing; full mode batches; withdrawal purges.
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { gunzipSync } from 'node:zlib'
import { createIonBlink } from '../src/core'
import type { BasicBeacon, RemoteConfig, ReplayChunk, WebBatch } from '../src/protocol'
import type { IonBlink, ReplayApi, ReplayStart, XStart } from '../src/types'
import { fnv1a } from '../src/util'

interface Sent {
  url: string
  body: unknown
}
let posts: Sent[] = []
let beacons: Sent[] = []
let config: Partial<RemoteConfig> = {}
let answer: object = {}
let idbOpened = 0
let cfgFetches = 0
const live: IonBlink[] = []
let keyN = 0

function decode(body: unknown): unknown {
  if (typeof body === 'string') return JSON.parse(body)
  return JSON.parse(gunzipSync(body as Uint8Array).toString())
}

console.debug = () => {} // the automation hints' DevTools probe logs at debug level

// The extras chunk's first import (cold, in the first test) could outlast that test's waits: its click stayed in the
// core's early buffer and the basic beacon had no $click (flaky). Loaded once here, each make() gets it at once.
beforeAll(() => import('../src/x'))

beforeEach(() => {
  posts = []
  beacons = []
  idbOpened = 0
  cfgFetches = 0
  answer = {}
  localStorage.clear()
  sessionStorage.clear()
  for (const c of document.cookie.split(';')) if (c.trim()) document.cookie = c.split('=')[0]!.trim() + '=; max-age=0; path=/'
  history.replaceState(null, '', '/')
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).includes('/v1/config/')) {
      cfgFetches++
      return new Response(JSON.stringify(config), { status: 200 })
    }
    posts.push({ url: String(url), body: decode(init!.body) })
    return new Response(JSON.stringify(answer), { status: 202 })
  }) as typeof fetch
  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    value: (url: string, body: string) => {
      beacons.push({ url, body: JSON.parse(body) })
      return true
    },
  })
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: {
      open: () => {
        idbOpened++
        return {} // a request that never completes: the queue stays in memory
      },
      deleteDatabase: () => ({}),
    },
  })
})

afterEach(() => {
  for (const ib of live.splice(0)) ib.consent('off') // old instances keep their listeners: make them inert
  localStorage.clear()
})

function make(
  opts: Parameters<IonBlink['init']>[1] = {},
  consentFirst?: Parameters<IonBlink['consent']>[0],
  loadReplay: () => Promise<ReplayStart> = () => Promise.reject(new Error('no replay in tests')),
): IonBlink {
  const ib = createIonBlink({
    dist: 'npm',
    loadX: () => import('../src/x').then((m) => m.start),
    loadReplay,
  })
  live.push(ib)
  if (consentFirst) ib.consent(consentFirst)
  ib.init('ib_pk_' + ('test' + ++keyN).padEnd(24, 'x'), opts)
  return ib
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
const click = (el: Element) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 10 }))

describe('basic mode (no consent yet in an opt-in region)', () => {
  test('stores nothing, opens no database, sends one id-free beacon per page with counts', async () => {
    config = { region_requires_consent: true, replay: { sample: 1 }, kill: false }
    document.body.innerHTML = '<button id="buy">Buy</button><input type="password" id="pw">'
    const ib = make()
    await tick(20)
    expect(ib.state().mode).toBe('basic')
    expect(ib.ids()).toBeUndefined()
    ib.event('signup_started', { plan: 'pro' })
    ib.event('signup_started')
    click(document.getElementById('buy')!)
    ib.set({ id: 'user_1', email: 'jane@example.com' })
    const pw = document.getElementById('pw') as HTMLInputElement
    pw.value = 'hunter2'
    pw.dispatchEvent(new Event('input', { bubbles: true }))
    await tick(20)
    window.dispatchEvent(new Event('pagehide'))
    await tick(5)

    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
    expect(document.cookie).toBe('')
    expect(idbOpened).toBe(0)
    expect(posts.length).toBe(0)
    expect(beacons.length).toBe(1)
    const b = beacons[0]!.body as BasicBeacon & Record<string, unknown>
    expect(beacons[0]!.url).toContain('lane=basic')
    expect(b).toMatchObject({ v: 1, lane: 'basic', page: '/', view: 1 })
    expect(b.names).toEqual({ signup_started: 2, $click: 1 })
    for (const k of ['anon', 'session', 'window', 'person', 'events', 'context']) expect(k in b).toBe(false)
    const json = JSON.stringify(beacons)
    expect(json).not.toContain('user_1')
    expect(json).not.toContain('jane@example.com')
    expect(json).not.toContain('hunter2')
  })

  test('requireConsent keeps basic even where the region does not ask', async () => {
    config = { region_requires_consent: false, replay: { sample: 1 }, kill: false }
    const ib = make({ requireConsent: true })
    await tick(20)
    expect(ib.state().mode).toBe('basic')
    expect(localStorage.length).toBe(0)
  })

  test('consent on the page upgrades to full and sends the page view held in memory', async () => {
    config = { region_requires_consent: true, replay: { sample: 0 }, kill: false }
    const ib = make()
    await tick(20)
    ib.event('pricing_viewed')
    ib.consent('full')
    await ib.flush()
    await tick(20)
    expect(ib.state().mode).toBe('full')
    const events = posts.flatMap((p) => (p.body as WebBatch).events.map((e) => e.e))
    expect(events).toContain('$page')
    expect(events).toContain('pricing_viewed')
    expect(events).toContain('$consent')
  })
})

describe('consent edge cases (security review)', () => {
  // bun test runs in UTC, which the timezone guess counts as "requires consent" (as for Europe/*)
  test('through a first-party proxy the server sees the proxy, not the visitor: the timezone guess stays a floor', async () => {
    config = { region_requires_consent: false, replay: { sample: 1 }, kill: false } // a proxy server in the US
    const viaProxy = make({ apiHost: '/ib' })
    await tick(20)
    expect(viaProxy.state().mode).toBe('basic')
    expect(localStorage.length).toBe(0)
    expect(posts.length).toBe(0)
    const direct = make() // api.ionblink.com sees the visitor's own IP: its answer decides
    await tick(20)
    expect(direct.state().mode).toBe('replay')
  })

  test('Global Privacy Control turns replay off by default; an explicit choice still decides', async () => {
    config = { region_requires_consent: false, replay: { sample: 1 }, kill: false }
    Object.defineProperty(navigator, 'globalPrivacyControl', { configurable: true, value: true })
    try {
      const ib = make()
      await tick(20)
      expect(ib.state().mode).toBe('full')
      expect(ib.state().replay).toEqual({ on: false, off_reason: 'gpc' })
      ib.consent('replay')
      expect(ib.state().mode).toBe('replay')
    } finally {
      delete (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl
    }
  })

  test('off sends nothing, not even the config request, until consent raises it', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const ib = make({}, 'off')
    const site = make({ mode: 'off' })
    await tick(20)
    window.dispatchEvent(new Event('pagehide'))
    await tick(5)
    expect(ib.state().mode).toBe('off')
    expect(site.state().mode).toBe('off')
    expect(cfgFetches).toBe(0)
    expect(posts.length + beacons.length).toBe(0)
    ib.consent('full')
    await tick(20)
    expect(ib.state().mode).toBe('full')
    expect(cfgFetches).toBe(1)
  })
})

describe('full mode', () => {
  test('the page view goes at once; then events coalesce (20 per request) with the envelope and context', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const ib = make({}, 'full')
    await tick(20)
    expect(ib.state().mode).toBe('full')
    expect(posts.length).toBe(1) // the first batch, without waiting for the 5 s cadence: a visitor may leave in a second
    const first = posts[0]!.body as WebBatch
    expect(posts[0]!.url).toMatch(/^https:\/\/api\.ionblink\.com\/v1\/batch\?k=ib_pk_test\d+x+&lane=events/)
    expect(first).toMatchObject({ v: 1, lane: 'events', mode: 'full', sdk: { name: 'ionblink-web', dist: 'npm' } })
    expect(first.events.map((e) => e.e)).toEqual(['$page'])
    expect(first.context!.page.path).toBe('/')
    expect(first.anon).toBe(ib.ids()!.anon)
    expect(first.session).toBe(ib.ids()!.session)
    for (let i = 0; i < 25; i++) ib.event('step', { i })
    await tick(30)
    expect(posts.length).toBe(2) // 20 reached: one request; the other 5 wait for the 5 s timer or flush
    const b = posts[1]!.body as WebBatch
    expect(b.events.length).toBe(20)
    expect(b.events[0]!.e).toBe('step')
    expect(b.seq).toBe(first.seq + 1)
    await ib.flush()
    expect(posts.length).toBe(3)
    expect((posts[2]!.body as WebBatch).events.length).toBe(5)
    expect((posts[2]!.body as WebBatch).seq).toBe(b.seq + 1)
    expect((posts[2]!.body as WebBatch).context).toBeUndefined() // context only when it changed
  })

  // in UTC the timezone asks, so the page starts in basic and the server's answer decides (a first visit elsewhere is
  // held the same way: the transport waits for the answer, tested in transport.test.ts)
  test('a page view waiting for the config answer goes at once when the answer allows it', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    let answerConfig!: () => void
    const gate = new Promise<void>((r) => (answerConfig = r))
    const real = globalThis.fetch
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).includes('/v1/config/')) await gate
      return real(url, init)
    }) as typeof fetch
    make()
    await tick(30)
    expect(posts.length).toBe(0) // the region's answer may still ask for consent
    answerConfig()
    await tick(30)
    expect(posts.length).toBe(1)
    expect((posts[0]!.body as WebBatch).events.map((e) => e.e)).toEqual(['$page'])
  })

  test('a config request that fails is asked again (5 s, then 20 s), so one failure does not cost the page its recording', async () => {
    config = { region_requires_consent: false, replay: { sample: 1 }, kill: false }
    let fails = 3
    const real = globalThis.fetch
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).includes('/v1/config/') && fails-- > 0) {
        cfgFetches++
        return new Response('busy', { status: 503 })
      }
      return real(url, init)
    }) as typeof fetch
    const waits: number[] = []
    const realTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      if (ms === 5000 || ms === 20000) waits.push(ms)
      return realTimeout(fn, ms === 5000 || ms === 20000 ? 1 : ms)
    }) as typeof setTimeout
    try {
      const ib = make()
      for (let i = 0; i < 100 && waits.length < 2; i++) await tick(10)
      await tick(30)
      expect(waits).toEqual([5000, 20000]) // two more tries, then it stops
      expect(cfgFetches).toBe(3)
      expect(ib.state().mode).toBe('basic') // UTC asks for consent while no answer came
      fails = 0
      const again = make()
      await tick(30)
      expect(again.state().mode).toBe('replay')
    } finally {
      globalThis.setTimeout = realTimeout
    }
  })

  test('a visitor who chose off after a failed config is not asked again; a hung config request is', async () => {
    config = { region_requires_consent: false, replay: { sample: 1 }, kill: false }
    const real = globalThis.fetch
    let hang = true
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).includes('/v1/config/')) {
        cfgFetches++
        if (hang) return new Promise<Response>(() => {}) // never answers
        return new Response('busy', { status: 503 })
      }
      return real(url, init)
    }) as typeof fetch
    const realTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((fn: () => void, ms?: number) => realTimeout(fn, ms === 3000 || ms === 5000 || ms === 20000 ? 1 : ms)) as typeof setTimeout
    try {
      make()
      for (let i = 0; i < 100 && cfgFetches < 3; i++) await tick(10)
      await tick(30)
      expect(cfgFetches).toBe(3) // the first hung: timed out, then asked twice more, and no more
      cfgFetches = 0
      hang = false
      const ib = make()
      await tick(0)
      ib.consent('off')
      await tick(60)
      expect(cfgFetches).toBe(1) // the first only
    } finally {
      globalThis.setTimeout = realTimeout
    }
  })

  test('the retried config, once it arrives, decides as if it had come first', async () => {
    config = { region_requires_consent: false, replay: { sample: 1 }, kill: false }
    let fails = 1
    const real = globalThis.fetch
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).includes('/v1/config/') && fails-- > 0) throw new TypeError('Failed to fetch')
      return real(url, init)
    }) as typeof fetch
    const realTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((fn: () => void, ms?: number) => realTimeout(fn, ms === 5000 ? 1 : ms)) as typeof setTimeout
    try {
      const ib = make()
      for (let i = 0; i < 100 && ib.state().mode !== 'replay'; i++) await tick(10)
      expect(cfgFetches).toBe(1) // the second try (the mock counts only answered ones)
      expect(ib.state().mode).toBe('replay')
    } finally {
      globalThis.setTimeout = realTimeout
    }
  })

  test('hidden hands what is queued to sendBeacon at once, uncompressed, and nothing is sent twice', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const ib = make({}, 'full')
    await tick(20)
    ib.event('read_more')
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    try {
      document.dispatchEvent(new Event('visibilitychange'))
      const beaconed = beacons.flatMap((b) => (b.body as WebBatch).events || []).map((e) => e.e)
      expect(beaconed).toContain('read_more') // in the same task: a phone may kill a hidden tab with no pagehide
      expect(beacons.every((b) => !b.url.includes('z=gzip'))).toBe(true)
    } finally {
      delete (document as unknown as { visibilityState?: string }).visibilityState
      document.dispatchEvent(new Event('visibilitychange')) // visible again: clears the replay stop timer
    }
    await tick(20)
    const posted = posts.flatMap((p) => (p.body as WebBatch).events || []).map((e) => e.e)
    expect(posted).not.toContain('read_more')
    expect(ib.state().mode).toBe('full')
  })

  test('batches cut while hidden say so, and what the page logs after the hide goes by beacon at once', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const ib = make({}, 'full')
    await tick(20)
    ib.event('before_hide')
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    try {
      document.dispatchEvent(new Event('visibilitychange'))
      // in the same task, by beacon (or by the keepalive fetch already carrying it)
      const hide = [...beacons, ...posts].map((b) => b.body as WebBatch).filter((b) => b.events.some((e) => e.e === 'before_hide'))
      expect(hide.length).toBe(1)
      expect(hide[0]!.hidden).toBe(true)
      expect(beacons.every((b) => (b.body as WebBatch).hidden === true)).toBe(true)
      // the site's own hide handler, after ours (a landing page's engagement event): sent now (a keepalive fetch, else a beacon),
      // not after the 5 s timer, which a phone may never let fire in a background tab
      const nb = beacons.length
      const np = posts.length
      ib.event('after_hide')
      await tick(5)
      const late = [...beacons.slice(nb), ...posts.slice(np)].map((b) => b.body as WebBatch)
      expect(late.flatMap((b) => b.events.map((e) => e.e))).toEqual(['after_hide'])
      expect(late.every((b) => b.hidden === true)).toBe(true)
    } finally {
      delete (document as unknown as { visibilityState?: string }).visibilityState
      document.dispatchEvent(new Event('visibilitychange'))
    }
    // visible again: batches carry no marker and wait for the cadence as before
    ib.event('back')
    await tick(20)
    expect(posts.flatMap((p) => (p.body as WebBatch).events.map((e) => e.e))).not.toContain('back')
    await ib.flush()
    const back = posts.map((p) => p.body as WebBatch).find((b) => b.events.some((e) => e.e === 'back'))!
    expect(back.hidden).toBeUndefined()
  })

  test('a report-only CSP violation is no error and no warning; an enforced one is an error', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const ib = make({}, 'full')
      const violate = (disposition: 'report' | 'enforce', uri: string) =>
        document.dispatchEvent(Object.assign(new Event('securitypolicyviolation'), { disposition, blockedURI: uri, effectiveDirective: 'connect-src', violatedDirective: 'connect-src' }))
      const csp = () => posts.flatMap((p) => (p.body as WebBatch).events).filter((e) => e.e === '$error' && (e.p as { kind?: string }).kind === 'csp')
      // a site's report-only policy "blocked" ingest while its batches got 202s
      await tick(20)
      violate('report', 'https://api.ionblink.com/v1/batch?k=ib_pk_x&lane=events')
      violate('enforce', 'https://cdn.example.com/widget.js') // not the SDK's: no hint (that one is said once per page)
      // the extras chunk handles them in order (replayed if it loads after them): once the second is in, the first was seen
      for (let i = 0; i < 100 && !csp().length; i++) {
        await ib.flush()
        await tick(20)
      }
      expect(csp().map((e) => (e.p as { message?: string }).message)).toEqual(['blocked https://cdn.example.com/widget.js'])
      expect(warn.mock.calls.some((c) => String(c[0]).includes('Content-Security-Policy'))).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })

  test('SPA navigation sends $page_leave and a new $page', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const ib = make({}, 'full')
    await tick(20)
    history.pushState(null, '', '/pricing?coupon=SECRET')
    history.pushState(null, '', '/pricing?coupon=OTHER') // query-only change: not a page view
    await ib.flush()
    const ev = posts.flatMap((p) => (p.body as WebBatch).events)
    expect(ev.map((e) => e.e)).toEqual(['$page', '$page_leave', '$signals', '$page'])
    expect(ev[3]!.p).toMatchObject({ path: '/pricing', nav: 'push', from: '/' })
    expect(JSON.stringify(posts)).not.toContain('SECRET')
  })

  test("a full load's $page says how the browser got there (a Back press, a reload); an SPA one doesn't", async () => {
    // ClassMetric (2026-12-05): two Back presses after a lesson, each a full load, read as the app redirecting them
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const real = performance.getEntriesByType.bind(performance)
    const nav = spyOn(performance, 'getEntriesByType').mockImplementation(((t: string) => (t === 'navigation' ? [{ type: 'back_forward' }] : real(t))) as typeof performance.getEntriesByType)
    try {
      const ib = make({}, 'full')
      await tick(20)
      history.pushState(null, '', '/pricing')
      await ib.flush()
      const pages = posts.flatMap((p) => (p.body as WebBatch).events).filter((e) => e.e === '$page')
      expect(pages[0]!.p).toMatchObject({ nav: 'load', nav_type: 'back_forward' })
      expect(pages[1]!.p).toMatchObject({ nav: 'push' })
      expect((pages[1]!.p as { nav_type?: string }).nav_type).toBeUndefined()
    } finally {
      nav.mockRestore()
    }
  })

  test("a page whose getEntriesByType throws still gets its $page (without nav_type) and the SDK runs on", async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const real = performance.getEntriesByType.bind(performance)
    const nav = spyOn(performance, 'getEntriesByType').mockImplementation(((t: string) => {
      if (t === 'navigation') throw new Error('a page replaced it')
      return real(t)
    }) as typeof performance.getEntriesByType)
    try {
      const ib = make({}, 'full')
      await tick(20)
      ib.event('after_boot')
      await ib.flush()
      const events = posts.flatMap((p) => (p.body as WebBatch).events)
      const page = events.find((e) => e.e === '$page')!
      expect(page.p).toMatchObject({ nav: 'load' })
      expect((page.p as { nav_type?: string }).nav_type).toBeUndefined()
      expect(events.some((e) => e.e === 'after_boot')).toBe(true)
    } finally {
      nav.mockRestore()
    }
  })

  test('scrolling inside an element counts in $signals as inner_scrolls; the page depth reads the tall container', async () => {
    // PostHog comparison 2026-12-02: a React Native Web app scrolled its views 78 times while every $signals said
    // scrolls 0 and scroll_pct 100 (the window never scrolls)
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    document.body.innerHTML = '<div id="chat"></div><div id="list"><div></div></div><div id="carousel"></div>'
    const ib = make({}, 'full')
    await tick(40)
    const size = (el: Element, h: number, total: number) => {
      Object.defineProperty(el, 'clientHeight', { configurable: true, value: h })
      Object.defineProperty(el, 'scrollHeight', { configurable: true, value: total })
    }
    // a chat view scrolling itself to the bottom on mount, with no input before it: not the visitor (no count, no
    // depth, no first interaction)
    const chat = document.getElementById('chat')!
    size(chat, 700, 1400)
    chat.scrollTop = 700
    chat.dispatchEvent(new Event('scroll'))
    await tick(30)
    const list = document.getElementById('list')!
    size(list, 600, 4000)
    list.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true })) // the visitor's input: the next second's scrolls count
    for (const y of [100, 250, 400]) {
      list.scrollTop = y
      list.dispatchEvent(new Event('scroll')) // a scroll event doesn't bubble: the capture listener on document sees it
      await tick(30)
    }
    list.dispatchEvent(new Event('scroll')) // no movement: not counted
    const carousel = document.getElementById('carousel')!
    carousel.scrollLeft = 300 // horizontal (an auto-advancing carousel): not counted
    carousel.dispatchEvent(new Event('scroll'))
    await tick(30)
    history.pushState(null, '', '/next')
    await ib.flush()
    const ev = posts.flatMap((p) => (p.body as WebBatch).events)
    const sig = ev.find((e) => e.e === '$signals')!.p as Record<string, unknown>
    expect(sig).toMatchObject({ scrolls: 0, inner_scrolls: 3, scroll_pct: 25 }) // (400 + 600) / 4000
    expect(sig.ttfi_ms).toBeDefined()
    expect(ev.find((e) => e.e === '$page_leave')!.p).toMatchObject({ path: '/', scroll_pct: 25 })
  })

  test('copy, paste and keys: where and which, never what was typed, copied or pasted', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    document.body.innerHTML = '<pre><code id="cmd">npm i ionblink-js</code></pre><input id="q" name="search" aria-label="Search docs"><input id="pw" type="password"><div class="ph-no-capture"><input id="hid"></div>'
    const ib = make({}, 'full')
    await tick(20)
    const q = document.getElementById('q')!
    const pw = document.getElementById('pw')!
    const key = (el: Element, k: string, o: KeyboardEventInit = {}) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, ...o }))
    // typed characters: never an event; AltGr (Ctrl+Alt) characters neither
    for (const k of ['s', 'e', 'c', 'R', 'E', 'T']) key(q, k)
    key(q, '@', { ctrlKey: true, altKey: true })
    key(q, 'Enter')
    key(document.body, 'k', { metaKey: true })
    key(document.body, 'c', { metaKey: true }) // copy: its own event
    key(pw, 'Enter') // a never-captured field: nothing
    key(document.getElementById('hid')!, 'Escape') // inside a no-capture region: nothing
    key(document.body, 'Escape')
    // copying page text: where, and how long, never the text
    const code = document.getElementById('cmd')!
    getSelection()!.selectAllChildren(code)
    document.dispatchEvent(new Event('copy', { bubbles: true }))
    getSelection()!.removeAllRanges()
    q.dispatchEvent(new Event('paste', { bubbles: true }))
    pw.dispatchEvent(new Event('paste', { bubbles: true }))
    await ib.flush()
    const ev = posts.flatMap((p) => (p.body as WebBatch).events)
    const keys = ev.filter((e) => e.e === '$key').map((e) => e.p as { key: string; field?: { type: string; label?: string; name?: string } })
    expect(keys.map((k) => k.key)).toEqual(['enter', 'meta+k', 'escape'])
    expect(keys[0]!.field).toEqual({ type: 'text', label: 'Search docs', name: 'search' })
    const copy = ev.filter((e) => e.e === '$copy').map((e) => e.p as { target: { tag: string; sel: string }; chars: number })
    expect(copy.length).toBe(1)
    expect(copy[0]!.chars).toBe('npm i ionblink-js'.length)
    expect(copy[0]!.target.sel).toContain('code#cmd')
    expect(JSON.stringify(copy[0])).not.toContain('npm i') // the element's text is the copied text: never sent
    const paste = ev.filter((e) => e.e === '$paste').map((e) => e.p)
    expect(paste).toEqual([{ field: { type: 'text', label: 'Search docs', name: 'search' } }])
    expect(JSON.stringify(ev.filter((e) => e.e === '$key' || e.e === '$paste'))).not.toMatch(/secRET|"@"/i)
  })

  test('identify keeps the masking level and tags batches with the person', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const ib = make({}, 'full')
    await tick(20)
    expect(ib.state().mask).toBe('inputs')
    ib.identify('user_42', { plan: 'pro' })
    expect(ib.state().mask).toBe('inputs') // starring text is the site's or the page's choice, never automatic
    ib.event('x')
    await ib.flush()
    const last = posts[posts.length - 1]!.body as WebBatch
    expect(last.person).toBe('user_42')
  })

  test('the site setting and the page option still raise masking, before and after identify', async () => {
    config = { region_requires_consent: false, replay: { sample: 0, mask: 'controls' }, kill: false }
    const site = make({}, 'full')
    await tick(20)
    expect(site.state().mask).toBe('controls')
    site.identify('user_1')
    expect(site.state().mask).toBe('controls')
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const page = make({ mask: 'text' }, 'full')
    await tick(20)
    page.identify('user_2')
    expect(page.state().mask).toBe('text')
    // remote config can't lower what the page asked for
    config = { region_requires_consent: false, replay: { sample: 0, mask: 'off' }, kill: false }
    const both = make({ mask: 'controls' }, 'full')
    await tick(20)
    expect(both.state().mask).toBe('controls')
  })

  test("with no page level, the site's setting decides, off included; inputs until it's known or when it's unknown", async () => {
    config = { region_requires_consent: false, replay: { sample: 0, mask: 'off' }, kill: false }
    const site = make({}, 'full')
    expect(site.state().mask).toBe('inputs')
    await tick(20)
    expect(site.state().mask).toBe('off')
    config = { region_requires_consent: false, replay: { sample: 0, mask: 'nothing' as never }, kill: false }
    const odd = make({}, 'full')
    await tick(20)
    expect(odd.state().mask).toBe('inputs')
  })

  test('the server flush_s hint is obeyed', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    answer = { flush_s: 1 }
    const ib = make({}, 'full')
    await tick(20)
    await ib.flush() // first answer carries flush_s: 1 (clamped to 2 s)
    const n = posts.length
    ib.event('later')
    await tick(1500)
    expect(posts.length).toBe(n)
    await tick(700)
    expect(posts.length).toBe(n + 1)
  })

  test('withdrawing consent purges the queue, deletes storage and sends only the withdrawal', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const ib = make({}, 'full')
    await tick(20)
    ib.event('queued_but_never_sent')
    const anon = ib.ids()!.anon
    expect(Object.keys(localStorage).some((k) => k.startsWith('ib_') && !k.startsWith('ib_consent_'))).toBe(true)
    ib.consent({ analytics: false })
    await tick(20)
    expect(ib.state().mode).toBe('basic')
    expect(ib.ids()).toBeUndefined()
    expect(Object.keys(localStorage).filter((k) => !k.startsWith('ib_consent_'))).toEqual([])
    expect(sessionStorage.length).toBe(0)
    expect(JSON.stringify(posts)).not.toContain('queued_but_never_sent')
    const w = beacons.find((b) => (b.body as WebBatch).events?.[0]?.e === '$consent')!
    expect((w.body as WebBatch).anon).toBe(anon)
    expect((w.body as WebBatch).events[0]!.p).toEqual({ mode: 'basic', analytics: false, replay: false, source: 'manual' })
  })

  test('headers() carries the ids for the site server to bind the session, and nothing without them', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const ib = make({}, 'full')
    await tick(20)
    const ids = ib.ids()!
    expect(ib.headers()).toEqual({ 'x-ionblink-anon': ids.anon, 'x-ionblink-session': ids.session })
    ib.consent({ analytics: false })
    await tick(20)
    expect(ib.headers()).toEqual({})
  })

  test('a throwing beforeSend keeps the event and reports one $sdk_error', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const ib = make(
      {
        beforeSend: () => {
          throw new Error('app bug')
        },
      },
      'full',
    )
    await tick(20)
    expect(() => ib.event('a')).not.toThrow()
    ib.event('b')
    await ib.flush()
    const ev = posts.flatMap((p) => (p.body as WebBatch).events)
    expect(ev.filter((e) => e.e === 'a' || e.e === 'b').length).toBe(2)
    expect(ev.filter((e) => e.e === '$sdk_error').length).toBe(1)
  })
})

describe('what keeps a session alive', () => {
  // production 2026-12-02: an app called set() every 60 s from a background tab; $set counted as activity, so one
  // visit lasted 10,504 s with the tab hidden after 85 s
  const clock = () => {
    const real = Date.now.bind(Date)
    let skew = 0
    const spy = spyOn(Date, 'now').mockImplementation(() => real() + skew)
    return { at: (min: number) => (skew = min * 60000), done: () => spy.mockRestore() }
  }
  const sessionsOf = (name: string) =>
    [...posts, ...beacons].map((b) => b.body as WebBatch).filter((b) => (b.events || []).some((e) => e.e === name)).map((b) => b.session)
  const sent = async (ib: IonBlink, name: string) => {
    for (let i = 0; i < 50 && !sessionsOf(name).length; i++) {
      await ib.flush()
      await tick(10)
    }
  }

  test('repeated set() calls never extend the session: the next input after 30 idle minutes starts a new one', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const c = clock()
    try {
      const ib = make({}, 'full')
      await tick(20)
      const first = ib.ids()!.session
      for (let m = 1; m <= 60; m++) {
        c.at(m)
        ib.set({ id: 'user_1', plan: 'pro' })
      }
      expect(ib.ids()!.session).toBe(first) // passive: no renewal either
      c.at(61)
      ib.event('back')
      expect(ib.ids()!.session).not.toBe(first)
      await sent(ib, 'back')
      expect(new Set(sessionsOf('$set'))).toEqual(new Set([first]))
      expect(sessionsOf('back')).toEqual([ib.ids()!.session])
    } finally {
      c.done()
    }
  })

  test('nothing called while the page is hidden counts as activity, set() or event()', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const c = clock()
    try {
      const ib = make({}, 'full')
      await tick(20)
      const first = ib.ids()!.session
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
      try {
        document.dispatchEvent(new Event('visibilitychange'))
        c.at(20)
        ib.set({ id: 'user_1' })
        ib.event('poll')
        window.dispatchEvent(new Event('scroll')) // the page's own timer scrolling: no activity either
      } finally {
        delete (document as unknown as { visibilityState?: string }).visibilityState
      }
      c.at(35) // 35 minutes after the last input, 15 after the hidden calls
      document.dispatchEvent(new Event('visibilitychange'))
      expect(ib.ids()!.session).toBe(first) // coming back is no input by itself
      ib.event('back')
      expect(ib.ids()!.session).not.toBe(first)
      await sent(ib, 'back') // one request in flight per lane
      expect(sessionsOf('poll')).toEqual([first])
    } finally {
      c.done()
    }
  })

  test('after 30 idle minutes, what a background tab sends on its own is dropped, not reopening the ended visit', async () => {
    // review of #13: passive events went out under the ended session, so a timer every 40 minutes kept landing on
    // it past 24 h, and each batch reopened it on the server
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const c = clock()
    try {
      const ib = make({}, 'full')
      await tick(20)
      const first = ib.ids()!.session
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
      try {
        document.dispatchEvent(new Event('visibilitychange'))
        for (const m of [40, 80, 24 * 60 + 40]) {
          c.at(m)
          ib.set({ id: 'user_1' })
          ib.event('poll')
        }
      } finally {
        delete (document as unknown as { visibilityState?: string }).visibilityState
      }
      document.dispatchEvent(new Event('visibilitychange'))
      expect(ib.ids()!.session).toBe(first) // nothing passive rotates either
      ib.event('back')
      expect(ib.ids()!.session).not.toBe(first)
      await sent(ib, 'back')
      expect(sessionsOf('poll')).toEqual([])
      expect(sessionsOf('$set')).toEqual([])
    } finally {
      c.done()
    }
  })
})

describe('clear errors for a wrong key (never echoing it)', () => {
  test('a secret key refuses to start and says why; a malformed key warns once; a site key is quiet', async () => {
    const err = spyOn(console, 'error').mockImplementation(() => {})
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const secret = 'ib_sk_' + 'z'.repeat(40)
      const a = createIonBlink({ dist: 'npm', loadX: () => import('../src/x').then((m) => m.start), loadReplay: () => Promise.reject(new Error('x')) })
      live.push(a)
      a.init(secret)
      await tick(5)
      expect(a.state().mode).toBe('off')
      expect(err.mock.calls.length).toBe(1)
      expect(String(err.mock.calls[0]![0])).toContain('secret key')
      expect(JSON.stringify(err.mock.calls)).not.toContain(secret)
      const b = createIonBlink({ dist: 'npm', loadX: () => import('../src/x').then((m) => m.start), loadReplay: () => Promise.reject(new Error('x')) })
      live.push(b)
      b.init('pk_live_123', { apiHost: 'https://ingest.test' })
      expect(warn.mock.calls.some((c) => String(c[0]).includes('does not look like a site key'))).toBe(true)
      expect(JSON.stringify(warn.mock.calls)).not.toContain('pk_live_123')
      warn.mockClear()
      make()
      expect(warn.mock.calls.some((c) => String(c[0]).includes('site key'))).toBe(false)
    } finally {
      err.mockRestore()
      warn.mockRestore()
    }
  })
})

describe('a secret key never goes out', () => {
  test('refused with padding or in another case too (it would otherwise travel in the config URL and ?k=)', async () => {
    const err = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const k of [' ib_sk_' + 'z'.repeat(40), 'IB_SK_' + 'z'.repeat(40) + '\n']) {
        const ib = createIonBlink({ dist: 'npm', loadX: () => import('../src/x').then((m) => m.start), loadReplay: () => Promise.reject(new Error('x')) })
        live.push(ib)
        ib.init(k)
        await tick(20)
        expect(ib.state().mode).toBe('off')
      }
      expect(err.mock.calls.length).toBe(2)
      expect(posts.length + beacons.length).toBe(0)
    } finally {
      err.mockRestore()
    }
  })
})

describe('stays out of the page’s way', () => {
  test('init returns at once: no storage, no request until the browser is idle; calls made meanwhile keep their time', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const ib = make()
    const t0 = Date.now()
    ib.event('early', { n: 1 })
    expect(localStorage.length).toBe(0)
    expect(posts.length).toBe(0)
    expect(ib.ids()).toBeUndefined()
    await tick(30)
    expect(ib.ids()).toBeDefined()
    await ib.flush()
    const ev = posts.flatMap((p) => (p.body as WebBatch).events || []).find((e) => e.e === 'early')
    expect(ev).toBeDefined()
    expect(Math.abs(ev!.t - t0)).toBeLessThan(15)
  })

  test('a page left before boot still sends what was called (a returning visitor whose choice is known)', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const ib = make({}, { analytics: true, replay: false })
    ib.event('left_fast')
    window.dispatchEvent(new Event('pagehide'))
    await tick(5)
    const all = [...posts, ...beacons].flatMap((p) => (p.body as WebBatch).events || [])
    expect(all.some((e) => e.e === 'left_fast')).toBe(true)
  })

  test('no cookie by default; storage "cookie" sets one first-party cookie under 100 bytes, without the person', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const a = make()
    await tick(30)
    a.identify('user_42')
    await a.flush()
    expect(document.cookie).toBe('')
    a.consent('off')

    const b = make({ storage: 'cookie' })
    await tick(30)
    b.identify('user_42')
    await b.flush()
    const cookies = document.cookie.split('; ').filter(Boolean)
    expect(cookies.length).toBe(1)
    expect(cookies[0]!.length).toBeLessThan(100)
    expect(cookies[0]).not.toContain('user_42')
    const ids = b.ids()!
    expect(cookies[0]).toContain(ids.anon.replace(/-/g, ''))
    expect(cookies[0]).toContain(ids.session.replace(/-/g, ''))
  })
})

describe('dev errors', () => {
  test('a CSP block of an SDK request says, once, which origin to allow and where', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    make()
    await tick(40)
    const block = (uri: string) =>
      document.dispatchEvent(Object.assign(new Event('securitypolicyviolation', { bubbles: true }), { blockedURI: uri, effectiveDirective: 'connect-src', violatedDirective: 'connect-src' }))
    block('https://api.ionblink.com/v1/batch?k=ib_pk_x&lane=events')
    block('https://api.ionblink.com/v1/config/ib_pk_x')
    const said = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('Content-Security-Policy'))
    warn.mockRestore()
    expect(said).toEqual(['[ionblink] Your Content-Security-Policy blocked https://api.ionblink.com. Add it to connect-src (and to script-src if you load the SDK from it).'])
  })
})

describe('replay controller (in the extras chunk)', () => {
  /** A stand-in recorder: counts loads, keeps the api it was started with, and its stops. */
  function recorder() {
    const r = { loads: 0, api: null as ReplayApi | null, stops: 0 }
    const load = () => {
      r.loads++
      const start: ReplayStart = (api) => {
        r.api = api
        return { flush: () => {}, stop: () => void r.stops++ }
      }
      return Promise.resolve(start)
    }
    return { r, load }
  }
  const replayEvents = () => posts.flatMap((p) => (p.body as WebBatch).events || []).filter((e) => e.e === '$replay').map((e) => e.p)

  test('starts after load and idle once sampled in; consent lowered to full stops it and says so', async () => {
    config = { region_requires_consent: false, replay: { sample: 1, mask_selectors: ['.secret'] }, kill: false }
    const { r, load } = recorder()
    const ib = make({ replay: { maskSelectors: ['.mine'] } }, undefined, load)
    await tick(40)
    expect(ib.state().replay).toEqual({ on: true })
    expect(r.loads).toBe(1)
    expect(r.api!.level).toBe('inputs')
    expect(r.api!.mask).toEqual(['.mine', '.secret'])
    ib.consent('full')
    await ib.flush()
    expect(r.stops).toBe(1)
    expect(ib.state().replay).toEqual({ on: false, off_reason: 'consent' })
    expect(replayEvents()).toEqual([{ state: 'started' }, { state: 'stopped', reason: 'mode' }])
  })

  test('sampled out or on a blocked path: the replay chunk is never fetched; leaving the blocked path starts it', async () => {
    config = { region_requires_consent: false, replay: { sample: 0 }, kill: false }
    const a = recorder()
    const ib = make({}, undefined, a.load)
    await tick(40)
    expect(ib.state().replay).toEqual({ on: false, off_reason: 'sampled_out' })
    expect(a.r.loads).toBe(0)
    ib.consent('off')

    config = { region_requires_consent: false, replay: { sample: 1 }, kill: false }
    history.replaceState(null, '', '/settings/billing')
    const b = recorder()
    const ib2 = make({ replay: { blockPaths: ['/settings/*'] } }, undefined, b.load)
    await tick(40)
    expect(ib2.state().replay).toEqual({ on: false, off_reason: 'blocked_path' })
    expect(b.r.loads).toBe(0)
    history.pushState(null, '', '/pricing')
    await tick(40)
    expect(ib2.state().replay).toEqual({ on: true })
    expect(b.r.loads).toBe(1)
    history.pushState(null, '', '/settings/team')
    expect(ib2.state().replay).toEqual({ on: false, off_reason: 'blocked_path' })
    expect(b.r.stops).toBe(1)
  })

  test('the recorder gets what decides the inspector: the site’s console and network switches, the page’s options', async () => {
    config = { region_requires_consent: false, replay: { sample: 1, console: true, network: true }, kill: false }
    const { r, load } = recorder()
    make({ apiHost: '/ib', replay: { network: false } }, 'replay', load) // a proxy host: the timezone may ask, so consent first
    await tick(40)
    expect(r.api!.cfg()).toMatchObject({ console: true, network: true })
    expect(r.api!.opts).toEqual({ network: false })
    expect(r.api!.fresh).toBe(true) // consent at boot: the page's earlier requests may be read
  })

  test('a recording that waited for the visitor’s consent reads no requests from before it', async () => {
    config = { region_requires_consent: true, replay: { sample: 1, network: true }, kill: false }
    const { r, load } = recorder()
    const ib = make({ requireConsent: true }, undefined, load)
    await tick(40)
    expect(r.api).toBeNull()
    ib.consent('replay')
    await tick(40)
    expect(r.api!.fresh).toBe(false)
  })

  test('a stricter mask restarts the recorder with a new snapshot at that level', async () => {
    config = { region_requires_consent: false, replay: { sample: 1 }, kill: false }
    const { r, load } = recorder()
    const ib = make({}, undefined, load)
    await tick(40)
    expect(ib.state().replay.on).toBe(true)
    ib.mask('text')
    await tick(40)
    expect(r.stops).toBe(1)
    expect(r.loads).toBe(2) // each start asks the loader; the real loaders fetch the chunk once
    expect(r.api!.level).toBe('text')
    expect(ib.state()).toMatchObject({ mask: 'text', replay: { on: true } })
  })

  test('another person starts a new session, and the recorder starts again so that session has its own snapshot', async () => {
    // production 2026-12-02: a sign-in as another account mid-page left the new session with incrementals only, so
    // nothing of it could play (rrweb's full snapshot had gone to the ended session)
    config = { region_requires_consent: false, replay: { sample: 1 }, kill: false }
    const { r, load } = recorder()
    const ib = make({}, undefined, load)
    await tick(40)
    ib.identify('user_a') // the first person keeps the session and the recorder
    await tick(40)
    const first = ib.ids()!.session
    expect([r.stops, r.loads]).toEqual([0, 1])
    ib.identify('user_b') // new session
    await tick(40)
    expect(ib.ids()!.session).not.toBe(first)
    expect([r.stops, r.loads]).toEqual([1, 2])
    expect(ib.state().replay.on).toBe(true)
  })

  test('the hide sends the recording’s $hidden marker in the same task; the return adds $visible', async () => {
    config = { region_requires_consent: false, replay: { sample: 1 }, kill: false }
    document.body.innerHTML = '<p>hello</p>'
    const ib = make({}, undefined, () => import('../src/replay-npm').then((m) => m.start))
    for (let i = 0; i < 100 && !ib.state().replay.on; i++) await tick(20) // the first import of rrweb can take a while
    expect(ib.state().replay).toEqual({ on: true })
    const marks = () => [...beacons, ...posts].filter((b) => b.url.includes('lane=replay')).flatMap((b) => (b.body as ReplayChunk).replay).filter((e) => e.type === 5).map((e) => (e.data as { tag: string }).tag)
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    try {
      document.dispatchEvent(new Event('visibilitychange'))
      // by beacon, or by the keepalive fetch already carrying it: a phone may kill a hidden tab without a pagehide
      expect(marks()).toEqual(['$hidden'])
    } finally {
      delete (document as unknown as { visibilityState?: string }).visibilityState
      document.dispatchEvent(new Event('visibilitychange'))
    }
    await ib.flush()
    expect(marks()).toEqual(['$hidden', '$visible'])
  })

  test('a cached config that records everyone loads the replay chunk alongside the extras chunk, not after it', async () => {
    const start = (cached: Partial<RemoteConfig>, opts: Parameters<IonBlink['init']>[1] = {}) => {
      const key = 'ib_pk_' + ('test' + ++keyN).padEnd(24, 'x')
      localStorage.setItem('ib_cfg_' + fnv1a(key).toString(36), JSON.stringify({ t: Date.now(), c: cached }))
      let loads = 0
      let release: (s: XStart) => void = () => {}
      const ib = createIonBlink({
        dist: 'npm',
        loadX: () => new Promise<XStart>((r) => (release = r)), // the extras chunk still on the wire
        loadReplay: () => (loads++, Promise.reject(new Error('no replay in tests'))),
      })
      live.push(ib)
      ib.consent('replay') // a returning visitor whose choice is stored (or no consent needed where they are)
      ib.init(key, opts)
      return { ib, loads: () => loads, x: () => import('../src/x').then((m) => release(m.start)) }
    }
    const a = start({ region_requires_consent: false, replay: { sample: 1 }, kill: false })
    await tick(20)
    expect(a.ib.state().mode).toBe('replay')
    expect(a.loads()).toBe(1)
    await a.x()
    await tick(20)
    expect(cfgFetches).toBe(0) // the cached config is fresh
    // sampled at less than everyone, the page's own replay options, or replay off: the controller decides, after the
    // extras chunk
    for (const b of [
      start({ region_requires_consent: false, replay: { sample: 0.5 }, kill: false }),
      start({ region_requires_consent: false, replay: { sample: 1 }, kill: false }, { replay: { blockPaths: ['/nope/*'] } }),
      start({ region_requires_consent: false, replay: { sample: 1, on: false }, kill: false }),
    ]) {
      await tick(20)
      expect(b.loads()).toBe(0)
    }
  })

  test('a recorder that threw, or a chunk that didn’t load, is not tried again at every tab switch', async () => {
    config = { region_requires_consent: false, replay: { sample: 1 }, kill: false }
    const toggle = () => {
      for (const v of ['hidden', 'visible']) {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v })
        document.dispatchEvent(new Event('visibilitychange'))
      }
      delete (document as unknown as { visibilityState?: string }).visibilityState
    }
    let starts = 0
    const throwing = () => Promise.resolve(((() => {
      starts++
      throw new Error('no MutationObserver')
    }) as unknown) as ReplayStart)
    const a = make({}, undefined, throwing)
    await tick(40)
    expect(a.state().replay).toEqual({ on: false, off_reason: 'unsupported' })
    toggle()
    toggle()
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })) // back from the bfcache
    await tick(40)
    expect(starts).toBe(1)
    expect(a.state().replay).toEqual({ on: false, off_reason: 'unsupported' })
    a.consent('off')

    let loads = 0
    const failing = () => (loads++, Promise.reject(new Error('blocked')))
    const b = make({}, undefined, failing)
    await tick(40)
    expect(b.state().replay).toEqual({ on: false, off_reason: 'load_failed' })
    toggle()
    toggle()
    await tick(40)
    expect(loads).toBe(1)
  })
})

