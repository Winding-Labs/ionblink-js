// The core: capture modes, identity, page views and SPA routing, listeners, batching, the basic lane and remote
// config. One instance per page. Every public method and listener runs inside guard().
// Budget: scripts/size.ts. What a visitor who leaves in the first second still needs (identity, consent, the page
// view, the context, the basic beacon) is here; signals, autocapture, vitals and the replay controller (which starts
// replay after the load event, or 3 s into the page, anyway) live in the extras chunk.

import type {
  BasicBeacon, CaptureMode, Event as IbEvent, MaskLevel, Props, RemoteConfig, ReplayChunk, ReplayOffReason, RrwebEvent,
  WebAutomation, WebBatch,
} from './protocol'
import { LIMITS } from './protocol'
import type { ConsentChoice, InitOptions, IonBlink, Person, ReplayStart, ReplayState, XHandle, XStart } from './types'
import { buildContext } from './context'
import { choiceToMode, isMode, killLevel, ORDER, parseConfig, rank, regionAsks, resolveMode, levelOf, timezone, tzRequiresConsent } from './consent'
import { actionable, boxOf } from './dom'
import { cleanProps, validName } from './props'
import { createSession, sessionCookie, type Session, type SessionState } from './session'
import { kv, wipe, type KV } from './storage'
import { basicPath, maskUrl, scrub, utmOf } from './scrub'
import { createTransport, type Outgoing, type Transport } from './transport'
import { fnv1a, guard, idle, now, perf, report, setReporter, uuid7, VERSION } from './util'

export const DEFAULT_API = 'https://api.ionblink.com'
const PRE_MAX = 300 // DOM events kept until the extras chunk arrives
const PEND_MAX = 100
const PEND_MS = 10 * 60 * 1000
const CHOICE_MS = 183 * 24 * 3600 * 1000 // a choice is asked again after 6 months (CNIL)
const CFG_MAX_AGE = 7 * 24 * 3600 * 1000
const PASSIVE = { capture: true, passive: true }

interface WinState {
  w: string
  s: string
  e: number
  r: number
  test?: string
}

export interface CoreDeps {
  dist: 'cdn' | 'npm'
  /** The extras chunk (signals, autocapture, vitals, automation hints, offline queue), loaded at init. */
  loadX(): Promise<XStart>
  /** The replay chunk (rrweb), loaded only when replay starts. */
  loadReplay(): Promise<ReplayStart>
}

/** A plain-words problem in the console; each ends by pointing at the place to fix it. */
const warn = (m: string, error?: 1): void => console[error ? 'error' : 'warn']('[ionblink] ' + m + ' in Sites, in the IonBlink app.')


export function createIonBlink(deps: CoreDeps): IonBlink {
  let started = false
  let waiting: [string, unknown[]][] | null = []
  let key = ''
  let api = DEFAULT_API
  let sfx = ''
  let o: InitOptions = {}
  let debug = false
  let mode: CaptureMode = 'off'
  let max: CaptureMode = 'replay'
  let choice: CaptureMode | undefined
  let early: CaptureMode | undefined
  let tzReq = true
  let cfg: RemoteConfig | null = null
  let cfgState: 'pending' | 'ok' | 'failed' = 'pending'
  let asked = false
  let cfgTries = 0
  let killed: 'all' | 'auto' | 'replay' | null = null
  let provisional = false
  let explicitMask: MaskLevel | undefined
  let consentKV: KV<{ m: CaptureMode; t: number }> | null = null
  let cfgKV: KV<{ t: number; c: RemoteConfig }> | null = null
  let sessKV: KV<SessionState> | null = null
  let winKV: KV<WinState> | null = null
  let session: Session | null = null
  let win: WinState = { w: uuid7(), s: '', e: 0, r: 0 }
  let transport: Transport | null = null
  let queued: Transport | null = null
  let buf: IbEvent[] = []
  let pend: IbEvent[] = []
  let ctxDirty = true
  let flushMs: number = LIMITS.eventsFlushMs
  let replayMs: number = LIMITS.replayFlushMs
  let timerE: ReturnType<typeof setTimeout> | null = null
  let hideTimer: ReturnType<typeof setTimeout> | null = null
  let serverReplayOff = false
  let sdkErrSent = false
  let automation: WebAutomation | undefined
  let hiddenAtStart = false
  let vitalsSent = false
  let x: XHandle | null = null
  let xLoad = false
  let pre: [string, Event | null, number, unknown][] = []
  let lastNav = 0
  let lastAct = 0
  let replay: ReplayState = { on: false, off: 'mode' }
  const navStart = typeof performance !== 'undefined' && performance.timeOrigin ? Math.round(performance.timeOrigin) : now()
  const page = { path: '', url: '', from: '', start: navStart, left: false }
  let basic: { view: 0 | 1; names: Record<string, number>; first: boolean } = { view: 1, names: {}, first: true }
  const sdk = (): WebBatch['sdk'] => ({ name: 'ionblink-web', v: VERSION, dist: deps.dist })

  const dbg = (...a: unknown[]): void => {
    if (debug) console.log('[ionblink]', ...a)
  }
  const full = (): boolean => mode === 'full' || mode === 'replay'
  const hidden = (): boolean => document.visibilityState === 'hidden'
  const ingest = (lane: string): string => api + '/v1/batch?k=' + encodeURIComponent(key) + '&lane=' + lane
  /** Fire-and-forget beacons: the basic lane, and the withdrawal $consent sent after the queue is purged. */
  const beacon = (lane: string, b: object): void => {
    try {
      navigator.sendBeacon && navigator.sendBeacon(ingest(lane), JSON.stringify(b))
    } catch (e) {
      report('beacon', e)
    }
  }
  const gpc = (): boolean => (navigator as { globalPrivacyControl?: unknown }).globalPrivacyControl === true
  /** Why replay is off, as batches say it: a mode below replay is the visitor's choice, their browser's Global Privacy
   *  Control, or the page's own `mode`, so a missing recording says which. */
  const offWhy = (r: ReplayOffReason | undefined): ReplayOffReason | undefined =>
    r !== 'mode' || mode === 'replay' ? r : choice && choice !== 'replay' ? 'consent' : gpc() && max === 'replay' ? 'gpc' : 'mode'
  const rstate = (): { on: boolean; off_reason?: ReplayOffReason } => (replay.on ? { on: true } : { on: false, off_reason: offWhy(replay.off) })
  const collect = (): boolean => full() || (mode === 'basic' && !choice)
  // the page's own level raised by the site's setting; without one, the site's setting, and inputs until it's known.
  // Signing in doesn't change it (as PostHog does)
  const level = (): MaskLevel => levelOf(explicitMask, cfg ? cfg.replay.mask : undefined, 'inputs')
  const autoOn = (k: 'clicks' | 'forms' | 'errors' | 'vitals' | 'signals'): boolean => {
    if (killed === 'all' || (killed === 'auto' && k !== 'signals')) return false
    const a = o.autocapture
    if (a === false || (a && typeof a === 'object' && a[k] === false)) return false
    return !(cfg && cfg.auto && cfg.auto[k] === false)
  }
  const resolve = (): CaptureMode =>
    resolveMode({
      choice,
      max,
      requiresConsent: !!o.requireConsent || regionAsks(cfg ? cfg.region_requires_consent : undefined, tzReq, api !== DEFAULT_API),
      killed: killed === 'all',
      gpc: gpc(),
    })

  // -------------------------------------------------------------------------------------------------------------
  // Batching
  // -------------------------------------------------------------------------------------------------------------

  function nextSeq(lane: 'events' | 'replay', s: string): number {
    if (win.s !== s) {
      win.s = s
      win.e = 0
      win.r = 0
    }
    const v = lane === 'events' ? win.e++ : win.r++
    winKV && winKV.set(win)
    return v
  }

  function perfNow(): WebBatch['perf'] {
    const st = transport!.stats()
    return {
      main_ms: { total: Math.round(perf.total), max_task: Math.round(perf.max * 10) / 10, over_4: perf.over4, over_50: perf.over50 },
      bytes_sent: st.bytes,
      queued: st.queued,
      dropped: st.dropped,
      errors: perf.errors,
    }
  }

  function context(): WebBatch['context'] {
    return buildContext({
      page,
      mode,
      mask: level(),
      replay: rstate(),
      automation,
      app: o.app,
      test: win.test,
    })
  }

  /** The envelope every batch shares (protocol.ts Envelope). */
  function env<L extends 'events' | 'replay'>(s: SessionState, lane: L): Omit<WebBatch, 'lane' | 'events'> & { lane: L } {
    const b: Omit<WebBatch, 'lane' | 'events'> & { lane: L } = {
      v: 1, batch: uuid7(), sent_at: 0, sdk: sdk(), anon: s.a, session: s.s, window: win.w,
      seq: nextSeq(lane, s.s), lane, mode: mode === 'replay' ? 'replay' : 'full',
    }
    if (s.p) b.person = s.p
    return b
  }

  function cutEvents(st?: SessionState, withPerf?: boolean): void {
    if (timerE) {
      clearTimeout(timerE)
      timerE = null
    }
    if (!session || !transport || !buf.length) return
    const s = st || session.peek()
    while (buf.length) {
      const b: WebBatch = { ...env(s, 'events'), events: buf.splice(0, LIMITS.maxEvents) }
      if (hidden()) b.hidden = true // the server ends a session hidden this long (PROTOCOL.md: phones hide without a pagehide)
      if (ctxDirty) {
        b.context = context()
        ctxDirty = false
      }
      if (withPerf) b.perf = perfNow()
      transport.enqueue(b)
    }
  }

  /** One chunk from the recorder. During a rotation session.peek() is still the ending session. */
  function sendReplay(events: RrwebEvent[]): void {
    if (!session || !transport || !events.length) return
    const b: ReplayChunk = { ...env(session.peek(), 'replay'), mode: 'replay', replay: events }
    transport.enqueue(b)
  }

  function cutReplay(): void {
    if (replay.handle) replay.handle.flush()
  }

  function split(b: Outgoing): [Outgoing, Outgoing] | null {
    const list: unknown[] = b.lane === 'events' ? b.events : b.replay
    if (list.length < 2) return null
    const mid = list.length >> 1
    const seq = win.s === b.session ? nextSeq(b.lane, b.session) : b.seq
    if (b.lane === 'events') {
      const rest: WebBatch = { ...b, batch: uuid7(), seq, events: b.events.slice(mid) }
      delete rest.context
      delete rest.perf
      return [{ ...b, events: b.events.slice(0, mid) }, rest]
    }
    return [{ ...b, replay: b.replay.slice(0, mid) }, { ...b, batch: uuid7(), seq, replay: b.replay.slice(mid) }]
  }

  /** While hidden, what the page logs (its own hide handler runs after ours) goes now and by beacon, as the hide's own
   *  batch did: a background tab's 5 s timer may never fire before a phone kills it. */
  function armE(): void {
    if (!timerE && buf.length)
      timerE = setTimeout(guard('flush', () => {
        cutEvents()
        hidden() && transport && transport.beaconAll()
      }), hidden() ? 0 : flushMs)
  }

  /** Every event goes through here. `active` events are user activity (they extend or start a session), except from a
   *  hidden page: what a background tab does on its own (an app's timer calling event()) must not keep a visit alive. */
  function capture(e: string, p: unknown, t: number = now(), active = true): void {
    if (mode === 'off') return
    const ev = (p === undefined ? { t, e } : { t, e, p }) as IbEvent
    if (mode === 'basic') {
      if (!/^\$(page|page_leave|signals|vitals|sdk_error|consent|replay|set)$/.test(e)) basic.names[e] = (basic.names[e] || 0) + 1
      if (!choice && pend.length < PEND_MAX) pend.push(ev) // memory only, sent if consent arrives on this page
      return
    }
    if (!session) return
    if (active && !hidden()) {
      if (session.touch(t)) onRotate()
    } else if (!session.live(t)) return // the visit ended: nothing passive reopens it (a background tab's timer)
    buf.push(ev)
    if (buf.length >= 20) cutEvents()
    else armE()
  }

  function onRotate(): void {
    ctxDirty = true
    if (replay.on) restartReplay()
  }

  // -------------------------------------------------------------------------------------------------------------
  // Modes
  // -------------------------------------------------------------------------------------------------------------

  function startFull(): void {
    const kind = o.storage === 'memory' ? 'memory' : o.storage === 'cookie' ? 'cookie' : 'local'
    sessKV = kv<SessionState>('ib_' + sfx, kind, o.cookieDomain, kind === 'cookie' ? sessionCookie : undefined)
    winKV = kv<WinState>('ib_w_' + sfx, kind === 'memory' ? 'memory' : 'session')
    if (provisional) {
      sessKV.hold(true)
      winKV.hold(true)
    }
    const w = winKV.get()
    if (w && typeof w.w === 'string' && typeof w.e === 'number' && typeof w.r === 'number') win = w
    const test = new URLSearchParams(location.search).get('ib_test')
    if (test) win.test = test.slice(0, 64)
    winKV.set(win)
    session = createSession(sessKV, now, (old) => {
      cutEvents(old)
      cutReplay()
    })
    const sameOrigin = api.charAt(0) === '/' || api.indexOf(location.origin + '/') === 0 || api === location.origin
    const headers: Record<string, string> = sameOrigin ? { 'Content-Type': 'text/plain', 'x-ib-origin': location.origin } : { 'Content-Type': 'text/plain' }
    const gz = typeof CompressionStream === 'function'
    transport = createTransport({
      url: (b, z) =>
        ingest(b.lane) + (z ? '&z=gzip' : '') +
        (b.lane === 'replay' ? '&s=' + b.session + '&w=' + b.window + '&q=' + b.seq + '&b=' + b.batch : ''),
      send: (url, body, keepalive) =>
        fetch(url, { method: 'POST', body: body as BodyInit, keepalive, credentials: 'omit', headers }).then(async (r) => {
          const ra = r.headers.get('retry-after')
          let answer
          if (r.ok) {
            const txt = await r.text()
            try {
              answer = txt ? JSON.parse(txt) : undefined
            } catch (e) {
              dbg('bad answer', e) // any 2xx is accepted; the body is optional
            }
          }
          return { status: r.status, retryAfter: ra ? parseFloat(ra) : undefined, answer }
        }),
      beacon: (url, body) => !!navigator.sendBeacon && navigator.sendBeacon(url, body),
      gzip: gz
        ? async (s: string) => new Uint8Array(await new Response(new Blob([s]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer())
        : null,
      now,
      schedule: (fn, ms) => setTimeout(guard('transport', fn), ms),
      split,
      onAnswer: (a) => {
        if (typeof a.flush_s === 'number' && isFinite(a.flush_s)) {
          flushMs = Math.min(60, Math.max(2, a.flush_s)) * 1000
          replayMs = Math.max(LIMITS.replayFlushMs, flushMs * 2)
        }
        if (a.replay === 'off' && !serverReplayOff) {
          serverReplayOff = true
          stopReplay('remote_off')
        }
      },
      onStop: (s) => warn('IonBlink refused events (' + s + '): ' + (s === 401 ? 'check the site key' : 'add ' + location.origin + ' to Allowed origins, or turn capture on,')),
    })
    if (provisional) transport.hold(true)
    attachQueue()
  }

  /** The offline queue (IndexedDB, from the extras chunk): once per transport, never while the first visit is held
   *  (opening the database writes storage). Attaching restores what earlier pages left. */
  function attachQueue(): void {
    if (!x || !transport || queued === transport || provisional || o.storage === 'memory') return
    queued = transport
    transport.attach(x.queue('ib-' + sfx))
  }

  /** The first-visit hold is over and the mode stays full: write what was held and start sending. */
  function release(): void {
    sessKV && sessKV.hold(false)
    winKV && winKV.hold(false)
    if (transport) transport.hold(false)
    attachQueue()
  }

  function stopFull(withdrawal: boolean, next: CaptureMode): void {
    stopReplay('mode')
    if (withdrawal && session) {
      // one last $consent with the anon id, so the server can carry out the withdrawal
      const b: WebBatch = { ...env(session.peek(), 'events'), sent_at: now(), events: [{ t: now(), e: '$consent', p: { mode: next, analytics: false, replay: false, source: 'manual' } }] }
      beacon('events', b)
    }
    buf = []
    pend = []
    transport && transport.clear()
    transport = null
    session = null
    if (timerE) clearTimeout(timerE)
    timerE = null
    try {
      if (typeof indexedDB !== 'undefined') indexedDB.deleteDatabase('ib-' + sfx)
    } catch (e) {
      report('idb.drop', e)
    }
    wipe(['ib_' + sfx, 'ib_w_' + sfx, 'ib_cfg_' + sfx], o.cookieDomain)
    sessKV = winKV = cfgKV = null
  }

  function enter(next: CaptureMode, why: 'init' | 'config' | 'consent'): void {
    const prev = mode
    if (next === prev && why !== 'init') return
    const was = prev === 'full' || prev === 'replay'
    const will = next === 'full' || next === 'replay'
    if (was && !will) stopFull(why === 'consent', next)
    mode = next
    dbg('mode', next, why)
    if (will && !was) {
      startFull()
      const held = pend.filter((e) => now() - e.t < PEND_MS)
      pend = []
      if (!held.some((e) => e.e === '$page')) startPage('load', page.start)
      for (const e of held) {
        const id = e.e === '$set' && e.p && (e.p as { id?: unknown }).id
        if (typeof id === 'string' && id && session) session.setPerson(id.slice(0, 200))
        buf.push(e)
      }
      // the page's first batch (its $page) goes now, not after the 5 s cadence: a visitor who leaves in the first
      // seconds still starts a session (a first visit's batch waits for the config answer: the transport is held).
      // The automation hints come at idle and ride the next batch's context.
      cutEvents()
    }
    if (next === 'basic' && prev !== 'basic') basic = { view: 1, names: {}, first: true }
    loadX()
    if (will) {
      ctxDirty = true
      if (next !== 'replay') stopReplay('mode')
      maybeReplay()
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Pages
  // -------------------------------------------------------------------------------------------------------------

  /** A new page view. `path` and `props` only from page() (a virtual page). */
  function startPage(nav: 'load' | 'push' | 'replace' | 'pop' | 'hash' | 'bfcache' | 'manual', t: number = now(), path?: string, props?: Props): void {
    const m = path ? maskUrl(path) : maskUrl(location.href, o.keepQuery)
    page.from = page.path
    page.path = m.path
    if (!path) page.url = m.url
    page.start = t
    page.left = false
    ctxDirty = true
    if (o.pages === false && nav !== 'manual') return
    const p: { path: string; nav: string; nav_type?: string; from?: string; title?: string; props?: Props } = { path: m.path, nav }
    // a full load says how the browser got here: a Back press or a reload is the visitor's, not a redirect
    if (nav === 'load' && typeof performance !== 'undefined' && performance.getEntriesByType)
      try {
        const n = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
        if (n) p.nav_type = n.type
      } catch (e) {
        report('page.nav_type', e) // a page's own getEntriesByType that throws: the $page goes without it
      }
    if (page.from && page.from !== m.path) p.from = page.from
    if (document.title && !path) p.title = scrub(document.title).slice(0, 200)
    const cp = cleanProps(props, true)
    if (cp) p.props = cp
    capture('$page', p, t)
  }

  function emitVitals(): void {
    if (vitalsSent || !x || !autoOn('vitals')) return
    vitalsSent = true
    const v = x.vitals()
    if (Object.keys(v).length) capture('$vitals', v, now(), false)
  }

  function emitSignals(t: number, always: boolean): void {
    if (x && autoOn('signals') && (always || x.dirty())) capture('$signals', x.summary(t), t, false)
  }

  function leavePage(t: number): void {
    if (page.left || mode === 'off') return
    page.left = true
    capture('$page_leave', { path: page.path, ms: Math.max(0, t - page.start), ...(x && x.page(t)) }, t, false)
    emitSignals(t, true)
    emitVitals()
  }

  function sendBasic(): void {
    if (mode !== 'basic') return
    const names = basic.names
    if (!basic.view && !Object.keys(names).length) return
    // page.path is still the page being left (an SPA navigation has already changed location)
    const b: BasicBeacon = { v: 1, lane: 'basic', sdk: sdk(), page: page.path || basicPath(location.href), view: basic.view }
    const ref = basic.first && /^(https?:\/\/)(?:[^/?#@]*@)?([^/?#]+)/.exec(document.referrer) // origin, no credentials
    if (ref) b.ref = ref[1]! + ref[2]
    const u = utmOf(location.search).utm
    if (u) b.utm = u
    if (Object.keys(names).length) b.names = names
    if (perf.errors) b.err = perf.errors
    basic = { view: 0, names: {}, first: false }
    beacon('basic', b)
  }

  function onNav(nav: 'push' | 'replace' | 'pop' | 'hash'): void {
    if (mode === 'off') return
    const path = maskUrl(location.href, o.keepQuery).path
    if (path === page.path) return // query-only changes and repeats are not page views
    const t = now()
    lastNav = t
    if (mode === 'basic') {
      sendBasic()
      basic.view = 1
    } else leavePage(t)
    fwd('nav', null, undefined, t)
    startPage(nav, t)
    x && x.replay.nav(path)
  }

  // -------------------------------------------------------------------------------------------------------------
  // Replay
  // -------------------------------------------------------------------------------------------------------------

  // the controller is in the extras chunk (replayctl.ts): replay is off until it arrives, so a stop without it only
  // records why
  const maybeReplay = (): void => {
    x && x.replay.maybe()
  }

  function stopReplay(reason?: ReplayOffReason): void {
    if (x) x.replay.stop(reason)
    else if (reason) replay = { on: false, off: reason }
  }

  const restartReplay = (): void => {
    x && x.replay.restart()
  }

  // -------------------------------------------------------------------------------------------------------------
  // Remote config
  // -------------------------------------------------------------------------------------------------------------

  function applyConfig(c: RemoteConfig): void {
    cfg = c
    cfgState = 'ok'
    killed = killLevel(c, 'ionblink-web', VERSION)
    if (c.flush_s) {
      flushMs = c.flush_s * 1000
      replayMs = Math.max(LIMITS.replayFlushMs, flushMs * 2)
    }
  }

  function settle(): void {
    const next = resolve()
    if (provisional) {
      provisional = false
      if (next === 'full' || next === 'replay') release()
    }
    if (next !== mode) enter(next, 'config')
    if (full() && cfg && cfgKV === null && o.storage !== 'memory') cfgKV = kv('ib_cfg_' + sfx, 'local')
    if (full() && cfg && cfgKV) cfgKV.set({ t: now(), c: cfg })
    if (replay.on && (killed === 'replay' || killed === 'all' || (cfg && cfg.replay.on === false))) stopReplay(killed ? 'killed' : 'remote_off')
    maybeReplay()
  }

  /** Once per page, and not in `off` (unless a stored kill switch may have been lifted): a visitor who chose off, or
   *  a site set to off, sends IonBlink nothing. When it doesn't come (offline, blocked, an error answer), replay stays
   *  off for now and the page asks twice more, 5 s and then 20 s later: one failed request doesn't cost the whole page
   *  its recording (`again`). */
  function fetchConfig(again?: boolean): void {
    // a visitor who chose off since asks nothing again either
    if ((again ? cfgState !== 'failed' : asked) || (mode === 'off' && killed !== 'all')) return
    asked = true
    // failed or timed out (asked again even while it hangs): at most two more requests in all
    const failed = (): void => {
      if (cfgState === 'pending') {
        cfgState = 'failed'
        settle()
      }
      if (cfgTries < 2) setTimeout(guard('config', () => fetchConfig(true)), cfgTries++ ? 20000 : 5000)
    }
    const timer = setTimeout(
      guard('config.timeout', () => {
        dbg('config timeout') // replay stays off, the timezone decides consent
        failed()
      }),
      3000,
    )
    fetch(api + '/v1/config/' + encodeURIComponent(key), { credentials: 'omit' })
      .then((r) => (r.ok ? r.json() : null))
      .then(
        guard('config', (j: unknown) => {
          clearTimeout(timer)
          const c = parseConfig(j)
          if (!c) return failed()
          applyConfig(c)
          settle()
        }),
        guard('config.fetch', (e: unknown) => {
          clearTimeout(timer)
          dbg('config', e) // offline or blocked: defaults, replay off
          failed()
        }),
      )
  }

  // -------------------------------------------------------------------------------------------------------------
  // Listeners (installed once; each checks the mode first)
  // -------------------------------------------------------------------------------------------------------------

  function activity(t: number): void {
    if (t - lastAct < 1000) return
    lastAct = t
    // never from a hidden page (a script scrolling a background tab)
    if (session && !hidden() && session.touch(t)) onRotate()
  }

  /** Hands a DOM event to the extras chunk, or keeps it (bounded) until the chunk arrives. */
  function fwd(type: string, e: Event | null, extra?: unknown, t: number = now()): void {
    if (mode === 'off') return
    if (x) return x.ev(type, e, t, extra, false)
    if (pre.length >= PRE_MAX) return
    if (type === 'click') extra = boxOf(actionable(e && e.target)) // the box where it was clicked, not where it is later
    pre.push([type, e, t, extra])
  }

  /** Loads the extras chunk once (not in mode off), then replays the early buffer into it. */
  function loadX(): void {
    if (x || xLoad || mode === 'off') return
    xLoad = true
    // a cached config records everyone and the page sets no replay options: the replay chunk loads alongside this one
    if (mode === 'replay' && cfg && !killed && cfg.replay.on && cfg.replay.sample >= 1 && !o.replay) deps.loadReplay().then(null, () => {})
    Promise.resolve()
      .then(() => deps.loadX())
      .then(
        guard('x.start', (start: XStart) => {
          const h = start({
            level,
            capture,
            on: autoOn,
            lastNav: () => lastNav,
            collect,
            report,
            rs: () => ({
              mode,
              sid: session ? session.peek().s : '',
              killed,
              cfg,
              failed: cfgState === 'failed',
              remoteOff: serverReplayOff,
              path: page.path,
              opts: o.replay || {},
            }),
            rget: () => replay,
            rset: (r) => {
              if (r.on !== replay.on || r.off !== replay.off) ctxDirty = true
              replay = r
            },
            loadReplay: deps.loadReplay,
            send: guard('replay.send', sendReplay),
            every: () => replayMs,
          }, navStart)
          const q = pre
          pre = []
          x = h
          for (const it of q) h.ev(it[0], it[1], it[2], it[3], true)
          attachQueue()
          maybeReplay()
          idle(
            guard('automation', () => {
              automation = h.automation(hiddenAtStart)
              ctxDirty = true
            }),
          )
        }),
        (e: unknown) => {
          pre = []
          if (mode === 'replay') replay = { on: false, off: 'load_failed' }
          report('x.load', e) // blocked or offline: page views and app events still flow; autocapture, signals and replay don't
        },
      )
  }

  function listen(): void {
    const d = document
    const w = window
    const on = (tg: EventTarget, type: string, fn: (e: never) => void, opt: AddEventListenerOptions = PASSIVE): void =>
      tg.addEventListener(type, guard(type, fn as (e: Event) => void) as EventListener, opt)
    const active = (tg: EventTarget, type: string, opt?: AddEventListenerOptions): void =>
      on(tg, type, (e: Event) => {
        const t = now()
        fwd(type, e, undefined, t)
        activity(t)
      }, opt)
    let lastMove = 0
    on(d, 'pointermove', (e: PointerEvent) => {
      const t = now()
      if (x || t - lastMove >= 100) {
        lastMove = t
        fwd('pointermove', e, undefined, t) // early: 10 samples a second, as the signals use
      }
      activity(t)
    })
    for (const type of ['pointerdown', 'click', 'keydown', 'input']) active(d, type)
    active(w, 'wheel', { passive: true })
    for (const type of ['pointerup', 'copy', 'paste', 'focusin', 'focusout', 'submit', 'selectionchange', 'securitypolicyviolation'])
      on(d, type, (e: Event) => fwd(type, e))
    for (const type of ['blur', 'error', 'unhandledrejection']) on(w, type, (e: Event) => fwd(type, e), { passive: true })
    on(w, 'scroll', (e: Event) => {
      const t = now()
      fwd('scroll', e, undefined, t)
      activity(t)
    }, { passive: true })
    on(d, 'visibilitychange', () => {
      const t = now()
      const h = hidden()
      fwd('visibilitychange', null, h, t)
      if (h) {
        if (full()) {
          emitSignals(t, false)
          emitVitals()
          cutEvents(undefined, true)
          cutReplay()
          // hidden is the last moment a phone promises (it may kill the tab without a pagehide), and a compressed
          // fetch may never leave: beacon now, as on pagehide. What can't be beaconed goes to the offline queue.
          transport && transport.beaconAll()
          if (hideTimer) clearTimeout(hideTimer)
          hideTimer = setTimeout(guard('replay.hidden', () => hidden() && stopReplay()), 60000)
        } else sendBasic()
      } else {
        if (hideTimer) clearTimeout(hideTimer)
        hideTimer = null
        if (mode === 'replay' && !replay.on && !replay.off) maybeReplay()
      }
    })
    on(w, 'pagehide', () => {
      const t = now()
      if (full()) {
        leavePage(t)
        cutEvents(undefined, true)
        cutReplay()
        transport && transport.beaconAll()
      } else sendBasic()
    }, { capture: true })
    on(w, 'pageshow', (e: PageTransitionEvent) => {
      if (!e.persisted || mode === 'off') return
      const t = now()
      fwd('nav', null, 1, t) // 1: from the back/forward cache (the recording starts again: x.ts)
      vitalsSent = true
      if (mode === 'basic') basic = { view: 1, names: {}, first: false }
      startPage('bfcache', t)
      if (mode === 'replay') maybeReplay()
    }, { capture: true })
    on(w, 'online', () => transport && void transport.pump(), { passive: true })
    if (o.pages !== false) {
      const h = history
      for (const m of ['pushState', 'replaceState'] as const) {
        const orig = h[m]
        h[m] = function (this: History, ...a: Parameters<History['pushState']>) {
          const r = orig.apply(this, a)
          guard('history', onNav)(m === 'pushState' ? 'push' : 'replace')
          return r
        }
      }
      on(w, 'popstate', () => onNav('pop'), { passive: true })
      on(w, 'hashchange', () => onNav('hash'), { passive: true })
    }
    setInterval(guard('signals.timer', () => full() && emitSignals(now(), false)), 30000)
  }

  // -------------------------------------------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------------------------------------------

  /** The part of init that touches storage and the page, run at idle. Then the calls made since init, in order. */
  function boot(): void {
    consentKV = kv('ib_consent_' + sfx, 'local') // the choice itself is strictly necessary storage
    const c = consentKV.get()
    if (c && isMode(c.m) && typeof c.t === 'number' && now() - c.t < CHOICE_MS) choice = c.m
    if (early) {
      choice = early
      consentKV.set({ m: early, t: now() })
    }
    tzReq = tzRequiresConsent(timezone())
    let fresh = false
    const mayStore = choice ? rank(choice) >= 2 : !o.requireConsent && !tzReq
    if (mayStore && o.storage !== 'memory') {
      cfgKV = kv('ib_cfg_' + sfx, 'local')
      const cc = cfgKV.get()
      const pc = cc && typeof cc.t === 'number' && now() - cc.t < CFG_MAX_AGE ? parseConfig(cc.c) : null
      if (pc && cc) {
        applyConfig(pc)
        fresh = now() - cc.t < (pc.ttl_s || 300) * 1000
      }
    }
    provisional = !cfg && !choice && !o.requireConsent && !tzReq
    page.path = maskUrl(location.href, o.keepQuery).path
    page.url = maskUrl(location.href, o.keepQuery).url
    mode = 'off'
    enter(resolve(), 'init')
    listen()
    if (!fresh) fetchConfig()
    else settle()
    const q = waiting || []
    waiting = null
    for (const c of q) (ib as unknown as Record<string, (...a: unknown[]) => void>)[c[0]]!(...c[1])
  }

  /** Between init and boot, public calls wait their turn (an event keeps the time it was made). */
  function later(m: string, a: unknown[]): boolean {
    if (!started || !waiting) return false
    waiting.push([m, a])
    return true
  }


  function onSdkError(where: string, err: unknown): void {
    dbg(where, err)
    if (sdkErrSent) return
    sdkErrSent = true
    const e = (err || {}) as { name?: unknown; message?: unknown }
    const type = String(e.name || typeof err).slice(0, 64)
    capture('$sdk_error', { where, type, message: scrub(String(e.message || err)).slice(0, 200), n: perf.errors }, now(), false)
  }

  const ib: IonBlink = {
    init: (k, opts) => {
      guard('init', () => {
        if (typeof document === 'undefined') return // server rendering: a no-op
        if (started) {
          if (k !== key) dbg('second key ignored')
          return
        }
        if (typeof k !== 'string' || !k) {
          warn('init needs your site key (ib_pk_…): copy it from the site')
          return
        }
        if (/ib_sk_/i.test(k)) {
          warn('That is a secret key: never put one in a page. Revoke it and use the site key (ib_pk_…)', 1)
          return
        }
        started = true
        key = k
        o = opts && typeof opts === 'object' ? opts : {}
        debug = o.debug !== undefined ? !!o.debug : /^(localhost|127\.0\.0\.1)$/.test(location.hostname) || /[?&]ib_debug=1/.test(location.search)
        if (!/^ib_pk_[0-9A-Za-z]{24}$/.test(k)) warn('That does not look like a site key (ib_pk_ and 24 letters or digits): copy it from the site')
        api = (typeof o.apiHost === 'string' && o.apiHost ? o.apiHost : DEFAULT_API).replace(/\/+$/, '')
        sfx = fnv1a(k).toString(36)
        max = isMode(o.mode) ? o.mode : 'replay'
        if (o.mask && ORDER.indexOf(o.mask) >= 0) explicitMask = o.mask
        setReporter(onSdkError)
        hiddenAtStart = hidden()
        // the rest (storage, the first page view, listeners, the config fetch) waits for an idle moment, so init never
        // competes with the page's own loading; calls made meanwhile wait in `waiting`
        idle(guard('boot', boot), 1000)
        addEventListener('pagehide', guard('boot.hide', () => {
          if (!waiting) return
          boot() // left before an idle moment: boot now and send what was called (boot's own listener is too late)
          if (full()) {
            leavePage(now())
            cutEvents(undefined, true)
            transport && transport.beaconAll()
          } else sendBasic()
        }), { capture: true, once: true })
      })()
      return ib
    },
    event: guard('event', (name: string, props?: Props, t?: number) => {
      if (later('event', [name, props, typeof t === 'number' ? t : now()])) return
      if (!validName(name)) return dbg('bad event name', name) // 1-64 characters, not starting with $
      let p = cleanProps(props, true)
      if (o.beforeSend) {
        try {
          const r = o.beforeSend({ name, props: p || {} })
          if (r === null) return
          if (r && validName(r.name)) {
            name = r.name
            p = cleanProps(r.props, true)
          }
        } catch (e) {
          report('beforeSend', e) // a throwing hook keeps the event
        }
      }
      capture(name, p, typeof t === 'number' ? t : now())
    }) as IonBlink['event'],
    set: guard('set', (person: Person) => {
      if (later('set', [person])) return
      if (!person || typeof person !== 'object') return
      const traits = (cleanProps(person, false) || {}) as Person
      let renewed = false
      if (session && typeof traits.id === 'string' && traits.id) {
        const cur = session.peek().p
        if (cur && cur !== traits.id) {
          cutEvents()
          session.reset()
          ctxDirty = true
          renewed = true
        } else cutEvents()
        session.setPerson(traits.id.slice(0, 200))
        ctxDirty = true
      }
      capture('$set', traits, now(), false) // passive: an app sets traits on its own (on a timer, from a background tab)
      // a new session needs its own full snapshot, as reset() and rotation give it: rrweb's went to the ended session
      if (renewed && replay.on) restartReplay()
    }) as IonBlink['set'],
    identify: (id, traits) => ib.set({ ...(traits || {}), id } as Person),
    page: guard('page', (path?: string, props?: Props) => {
      if (later('page', [path, props])) return
      if (mode === 'off') return
      const t = now()
      if (full()) leavePage(t)
      else sendBasic()
      fwd('nav', null, undefined, t)
      startPage('manual', t, typeof path === 'string' && path ? path : undefined, props)
      if (mode === 'basic') basic.view = 1
    }) as IonBlink['page'],
    reset: guard('reset', () => {
      if (later('reset', [])) return
      if (!session) return
      cutEvents()
      cutReplay()
      session.reset()
      ctxDirty = true
      if (replay.on) restartReplay()
    }) as IonBlink['reset'],
    consent: guard('consent', (c: ConsentChoice) => {
      const m = choiceToMode(c)
      if (!m) return dbg('bad consent', c) // a mode or { analytics, replay }
      if (!started) {
        early = m
        return
      }
      if (later('consent', [c])) return
      choice = m
      consentKV && consentKV.set({ m, t: now() })
      const next = resolve()
      const held = provisional
      if (provisional) {
        provisional = false
        if (next === 'full' || next === 'replay') release()
      }
      const before = mode
      enter(next, held ? 'config' : 'consent') // nothing left the browser while held: no withdrawal to send
      fetchConfig() // the first request of a page that started in off
      if (full()) capture('$consent', { mode, analytics: true, replay: mode === 'replay', source: 'manual' })
      else if (before !== mode) dbg('purged', mode)
    }) as IonBlink['consent'],
    mask: guard('mask', (lvl: MaskLevel) => {
      if (later('mask', [lvl])) return
      if (ORDER.indexOf(lvl) < 0) return dbg('bad mask', lvl)
      explicitMask = lvl
      ctxDirty = true
      restartReplay()
    }) as IonBlink['mask'],
    flush: () =>
      Promise.resolve(
        guard('flush', () => {
          if (!full()) return
          cutEvents(undefined, true)
          cutReplay()
          return transport ? transport.pump() : undefined // pump never rejects
        })(),
      ),
    ready: (cb) => {
      if (later('ready', [cb])) return
      setTimeout(guard('ready', () => typeof cb === 'function' && cb(ib)), 0)
    },
    ids: () => {
      if (!session) return undefined
      const s = session.peek()
      const r: { anon: string; session: string; window: string; person?: string } = { anon: s.a, session: s.s, window: win.w }
      if (s.p) r.person = s.p
      return r
    },
    headers: () => {
      const i = ib.ids() // like ids(), nothing here can throw
      const h: Record<string, string> = i ? { 'x-ionblink-anon': i.anon, 'x-ionblink-session': i.session } : {}
      return h
    },
    state: () => ({ mode, mask: level(), replay: rstate() }),
  }
  return ib
}

