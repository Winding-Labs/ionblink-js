// The inspector chunk: console lines and fetch/XHR timings for recorded sessions, as rrweb plugin events on the replay
// lane (`rrweb/console@1`, and `rrweb/network@1` in IonBlink's shape: ConsolePayload and NetworkRequest in
// protocol.ts, PROTOCOL.md "Console and network"). The replay chunk loads it only when the site turned capture on in
// IonBlink (remote config `replay.console` / `replay.network`), the page didn't refuse it (init `replay.console` /
// `replay.network: false`), and the session is recorded.
//
// The wrappers go in once per page and stay. stop() only detaches the recording, so a restart (session rotation, a new
// masking level) never wraps twice, and a library that wrapped console or fetch after us keeps working. With nothing
// attached they pass every call straight through.
//
// Privacy, before anything leaves the page:
//   console   each argument becomes JSON text. Every string in it (and every key) is masked raw, before it is cut or
//             JSON-escaped: credentials after an auth scheme ('Bearer …', 'Basic …') are starred, URLs lose their query
//             and fragment (path segments as below), and scrub() stars emails, card and phone numbers, IBANs, SSNs, JWTs,
//             API keys and long tokens. At the `text` mask level every character of the page's text is starred, as the
//             replay shows its page text. Only plain objects and arrays are opened, at most 3 deep and 20 keys or items
//             wide; anything else is its class name (a DOM node its tag, a typed array its length, a framework object,
//             Location or an event '[SyntheticEvent]'), so a value never leaves through an object the page didn't build
//             itself. Values under keys that name a secret (password, token, authorization, cookie, session id, csrf,
//             card, email, phone…) become '********'. A line keeps LINE characters in all. Stack frames are code
//             locations: URLs without query or fragment, scrubbed. The SDK's own lines ('[ionblink] …') are skipped.
//   network   the URL keeps its origin and path: the query and fragment go (the page's keepParams stay, values
//             scrubbed), path segments carrying an email, a long id or a token become ':redacted', and credentials in a
//             URL never appear. Method, status, times and sizes only: never a header or a body. The SDK's own requests
//             are skipped. Requests from before capture started are read from the browser's buffer only on the page the
//             visitor landed on, and only when the recording didn't wait for their consent.
// Turning capture off: the site's switch is read again on every line and request, so a config that arrives later (the
// next page load, at most ttl_s after the change) stops it.
// Floods: each stream refills RATE a second up to BURST and stops for the page after MAX_LINES lines (or MAX_CHARS
// characters) or MAX_REQS requests. What's skipped is said in one '[ionblink]' line, so a gap is never silent.

// Runtime imports: none. scrub() and seg() come from the replay chunk (InspectApi), so this chunk carries no copy of
// them on the CDN and, in an npm build, shares no module with the initial bundle that its other chunks don't (a new
// shared module would split the initial bundle into one more file, which compresses worse).
import type { ConsolePayload, NetworkRequest, RrwebEvent } from './protocol'
import type { InspectApi, InspectHandle } from './types'

/** Characters one console line keeps, all its arguments together. */
export const LINE = 2000
export const MAX_LINES = 1000
export const MAX_CHARS = 400_000
export const MAX_REQS = 1000
/** Lines (or requests) a second once the burst is spent. */
export const RATE = 20
export const BURST = 100
/** How long a finished request waits for the browser's timing entry before it goes without one. */
const WAIT_MS = 1500
const LEVELS = ['log', 'info', 'warn', 'error'] as const
// protocol.ts CONSOLE_PLUGIN and NETWORK_PLUGIN, written out (no runtime imports, above)
const CONSOLE_PLUGIN = 'rrweb/console@1'
const NETWORK_PLUGIN = 'rrweb/network@1'
type Level = (typeof LEVELS)[number]
/** Keys whose values never leave the page: the never-captured fields' words, plus credentials. */
// `auth` but not `author(s)`; `authorization` and `authority` are caught
const SECRET = /pass|pwd|secret|token|auth(?!or(?!i))|bearer|cookie|session.?id|sessid|(?:^|[^a-z])sid(?:$|[^a-z])|csrf|xsrf|signature|credential|card|cc-?num|cvc|cvv|iban|ssn|otp|e-?mail|phone|api.?key|private.?key/i
/** A credential after an auth scheme in text: an Authorization header's value logged as a string. */
const AUTHZ = /\b(?:Bearer|Basic|Digest|Token)\s+[\w.~+/=-]{6,}/gi
const URLS = /\bhttps?:\/\/[^\s"'<>()\\]+/gi

let cur: InspectApi | null = null
const stars = (s: string): string => s.replace(/\S/g, '*')
let scrub: (s: string) => string = stars // until start(): nothing readable
let seg: (p: string) => string = () => '/:redacted'
let wrapped = 0 // 1: console, 2: network
let swept = false
let busy = false // recording a line: a reporter or the SDK's own logging never loops back in

interface Bucket {
  n: number
  at: number
  used: number
  chars: number
  skipped: number
  done: boolean
}
const bucket = (): Bucket => ({ n: BURST, at: 0, used: 0, chars: 0, skipped: 0, done: false })
const con = bucket()
const net = bucket()

const plugin = (name: string, payload: object): RrwebEvent => ({ type: 6, data: { plugin: name, payload }, timestamp: Date.now() })

/** A '[ionblink]' line about the capture itself (skipped or stopped), outside the budget. */
function note(text: string): void {
  if (cur) cur.push(plugin(CONSOLE_PLUGIN, { level: 'warn', trace: [], payload: [JSON.stringify('[ionblink] ' + text)] } satisfies ConsolePayload))
}

/** One unit of a stream's budget, or false (and the gap counted, then said once the flood is over). */
function take(b: Bucket, max: number, what: string): boolean {
  if (b.done) return false
  if (b.used >= max || b.chars > MAX_CHARS) {
    b.done = true
    note(what + ' capture stopped for this page after ' + b.used)
    return false
  }
  const t = Date.now()
  b.n = Math.min(BURST, b.n + ((t - b.at) * RATE) / 1000)
  b.at = t
  if (b.n < 1) {
    if (!b.skipped++)
      setTimeout(() => {
        if (b.skipped && !b.done) note(b.skipped + ' ' + what + ' skipped: more than ' + RATE + ' a second')
        b.skipped = 0
      }, 1000)
    return false
  }
  b.n--
  b.used++
  return true
}

/** A string from the page as it may leave (see the top of this file), at most `max` characters: masked raw, with room
 *  for an email or a token across the cut, then cut. */
export function str(s: string, max: number): string {
  let t = s.slice(0, max + 320)
  t = cur && cur.star ? stars(t) : scrub(t.replace(AUTHZ, stars).replace(URLS, (u) => cleanUrl(u, []) || u.split(/[?#]/)[0]!))
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

const plain = (o: object): boolean => {
  const p = Object.getPrototypeOf(o) as unknown
  return p === Object.prototype || p === null
}
const kind = (o: object): string => {
  const p = Object.getPrototypeOf(o) as { constructor?: { name?: unknown } } | null
  const c = p && p.constructor && p.constructor.name
  return typeof c === 'string' && c ? c.slice(0, 60) : 'Object'
}

/** One argument as JSON text, bounded: at most 100 values visited, nested strings cut to 300 characters. */
export function text(v: unknown, room: number): string {
  if (typeof v === 'string') return JSON.stringify(str(v, room))
  let n = 0
  const seen: unknown[] = []
  const walk = (x: unknown, d: number): unknown => {
    if (++n > 100) return '…'
    if (x === null || typeof x === 'boolean') return x
    switch (typeof x) {
      case 'string':
        return str(x, 300)
      case 'number':
        return isFinite(x) ? x : String(x)
      case 'undefined':
        return 'undefined'
      case 'bigint':
        return x + 'n'
      case 'symbol':
        return String(x)
      case 'function':
        return 'ƒ ' + (x.name ? str(x.name, 60) : 'anonymous')
    }
    const o = x as object
    if (o instanceof Error) return str(o.name + ': ' + o.message, 300)
    if (o instanceof Date) return isNaN(o.getTime()) ? 'Invalid Date' : o.toISOString()
    if (o instanceof RegExp) return String(o)
    if (typeof Node !== 'undefined' && o instanceof Node) return '<' + o.nodeName.toLowerCase() + '>'
    if (o === window) return '[Window]'
    if (seen.indexOf(o) >= 0) return '[Circular]'
    if (o instanceof Map || o instanceof Set) return (o instanceof Map ? 'Map(' : 'Set(') + o.size + ')'
    // a typed array (an ImageData's pixels, say) by its length: listing millions of indexes would freeze the page
    if (ArrayBuffer.isView(o)) return kind(o) + '(' + ((o as { length?: number }).length ?? o.byteLength) + ')'
    // only what the page built itself is opened: a class instance (a React event and its fiber, Location, a store) is
    // its name, so an input's value never leaves through one, and no framework getter runs
    if (!Array.isArray(o) && !plain(o)) return '[' + kind(o) + ']'
    if (d > 2) return Array.isArray(o) ? '[Array(' + o.length + ')]' : '[Object]'
    seen.push(o)
    let r: unknown
    if (Array.isArray(o)) {
      const a = o.slice(0, 20).map((y) => walk(y, d + 1))
      if (o.length > 20) a.push('… ' + (o.length - 20) + ' more')
      r = a
    } else {
      const out: Record<string, unknown> = {}
      const ks = Object.keys(o)
      for (const k of ks.slice(0, 20)) {
        if (k === '__proto__') continue
        let y: unknown
        try {
          y = (o as Record<string, unknown>)[k]
        } catch (e) {
          y = '[unreadable]' // a throwing getter
        }
        out[str(k, 100)] = SECRET.test(k) && y !== null && y !== undefined && y !== '' ? '********' : walk(y, d + 1)
      }
      if (ks.length > 20) out['…'] = ks.length - 20 + ' more keys'
      r = out
    }
    seen.pop()
    return r
  }
  try {
    const j = JSON.stringify(walk(v, 0))
    return j === undefined ? String(v) : j
  } catch (e) {
    return '"[unreadable]"' // a Proxy that throws on ownKeys, say
  }
}

/** Stack frames: 'at …' (V8) or 'fn@url:line:col' (Firefox, Safari), at most 10. They are code locations (a frame
 *  can still carry page text: the player shows them as text, never as links): URLs lose their query and fragment, then
 *  scrubbed, then cut. */
export function frames(stack: unknown): string[] {
  const out: string[] = []
  if (typeof stack !== 'string') return out
  for (const l of stack.slice(0, 8000).split('\n')) {
    const f = l.trim()
    if (f.indexOf('at ') !== 0 && !/@[^@]*:\d+(?::\d+)?$/.test(f)) continue
    const s = scrub(f.slice(0, 620).replace(/[?#][^\s:)]*/g, '').replace(URLS, (u) => cleanUrl(u, []) || u))
    out.push(s.length > 300 ? s.slice(0, 299) + '…' : s)
    if (out.length >= 10) break
  }
  return out
}

/** Records one console line, masked and cut (see the top of this file). `trace`: read only once the line is let
 *  through; `lead`: the SDK's own words ('Uncaught'), never starred. */
export function line(level: Level, args: ArrayLike<unknown>, trace?: () => string[], lead?: string): void {
  const a = cur
  if (!a || !a.console || busy) return
  const first = args[0]
  if (typeof first === 'string' && first.indexOf('[ionblink]') === 0) return
  busy = true
  try {
    if (!take(con, MAX_LINES, 'console lines')) return
    const out: string[] = lead ? [JSON.stringify(lead)] : []
    let room = LINE - (lead ? lead.length + 2 : 0)
    let tr = trace ? trace() : []
    for (let i = 0; i < args.length && room > 0; i++) {
      const v = args[i]
      if (v instanceof Error && !tr.length) tr = frames(v.stack)
      // every string in it was masked raw (str()): a cut here only drops characters
      let s = text(v, room)
      if (s.length > room) s = s.slice(0, Math.max(0, room - 1)) + '…'
      room -= s.length
      out.push(s)
    }
    con.chars += LINE - room
    a.push(plugin(CONSOLE_PLUGIN, { level, trace: tr, payload: out } satisfies ConsolePayload))
  } catch (e) {
    a.report('inspect.console', e)
  } finally {
    busy = false
  }
}

function wrapConsole(): void {
  const c = console as unknown as Record<Level, (...a: unknown[]) => void>
  for (const l of LEVELS) {
    const orig = c[l]
    if (typeof orig !== 'function') continue
    c[l] = function (this: unknown, ...a: unknown[]) {
      line(l, a)
      return orig.apply(this, a)
    }
  }
  addEventListener('error', (e: ErrorEvent) => {
    const err = e.error as unknown
    if (err instanceof Error) line('error', [err.name + ': ' + err.message], () => frames(err.stack), 'Uncaught')
    else line('error', [e.message || 'Script error'], () => (e.filename ? frames('at ' + e.filename + ':' + e.lineno + ':' + e.colno) : []), 'Uncaught')
  })
  addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => {
    const r = e.reason as unknown
    if (r instanceof Error) line('error', [r.name + ': ' + r.message], () => frames(r.stack), 'Uncaught (in promise)')
    else line('error', [r], undefined, 'Uncaught (in promise)')
  })
}

// ── network ─────────────────────────────────────────────────────────────────────────────────────────────────────────

interface Req {
  url: string
  method: string
  type: NetworkRequest['initiatorType']
  t0: number
  t1?: number
  status?: number
  error?: NetworkRequest['error']
  pe?: PerformanceResourceTiming
  timer?: ReturnType<typeof setTimeout>
}
/** Started and not sent yet: waiting to end, or for their timing entry. */
let open: Req[] = []

const abs = (u: unknown): URL | null => {
  try {
    return new URL(String(u), location.href)
  } catch (e) {
    return null // not a URL: nothing to record
  }
}
// the SDK's own requests, wherever they go (api.ionblink.com, the CDN, or a first-party proxy at any path or host): an
// ingest batch is …/v1/batch?k=…&lane=… whatever the key looks like (recording it would send another batch), a config
// request ends in the site key
const own = (u: URL): boolean =>
  /^(api|cdn)\.ionblink\.com$/.test(u.hostname) || (/\/v1\/batch$/.test(u.pathname) && u.searchParams.has('k') && u.searchParams.has('lane')) || /\/v1\/config\/ib_pk_[^/]*$/.test(u.pathname)
const ms = (n: number): number => Math.max(0, Math.round(n))
const origin = (): number => performance.timeOrigin || Date.now() - performance.now()

/** Origin and path only (see the top of this file). */
export function cleanUrl(href: string, keep: string[]): string {
  let u: URL
  try {
    u = new URL(href)
  } catch (e) {
    return ''
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return u.protocol
  let q = ''
  if (keep.length)
    u.searchParams.forEach((v, k) => {
      if (keep.indexOf(k) >= 0) q += (q ? '&' : '?') + encodeURIComponent(k) + '=' + encodeURIComponent(scrub(v.slice(0, 520)).slice(0, 200))
    })
  return (u.origin + seg(u.pathname)).slice(0, 1000) + q
}

/** Sizes and phases from the browser's timing entry (phases only when it exposes them). */
function fill(q: NetworkRequest, pe: PerformanceResourceTiming): void {
  if (typeof pe.transferSize === 'number') q.transferSize = pe.transferSize
  if (typeof pe.encodedBodySize === 'number') q.encodedBodySize = pe.encodedBodySize
  if (!(pe.responseStart > 0)) return
  const t: NonNullable<NetworkRequest['timing']> = {}
  let any = false
  const put = (k: keyof typeof t, v: number): void => {
    if (ms(v) > 0) any = !!(t[k] = ms(v))
  }
  put('dns', pe.domainLookupEnd - pe.domainLookupStart)
  put('connect', pe.connectEnd - pe.connectStart)
  if (pe.secureConnectionStart > 0) put('tls', pe.connectEnd - pe.secureConnectionStart)
  put('wait', pe.responseStart - (pe.requestStart || pe.startTime))
  put('download', pe.responseEnd - pe.responseStart)
  if (any) q.timing = t
}

function begin(u: unknown, m: unknown, type: Req['type']): Req | null {
  if (!cur || !cur.network) return null
  const p = abs(u)
  if (!p || own(p)) return null
  const r: Req = { url: p.href, method: (typeof m === 'string' && m ? m : 'GET').toUpperCase().slice(0, 12), type, t0: performance.now() }
  open.push(r)
  if (open.length > 200) open.shift()
  return r
}

function end(r: Req, status: number, error?: Req['error']): void {
  r.t1 = performance.now()
  r.status = status
  if (error) r.error = error
  if (r.pe) send(r)
  else r.timer = setTimeout(() => send(r), WAIT_MS)
}

function entry(pe: PerformanceResourceTiming): void {
  if (pe.initiatorType !== 'fetch' && pe.initiatorType !== 'xmlhttprequest') return
  for (const r of open)
    if (!r.pe && r.url === pe.name && r.t0 <= pe.startTime + 20) {
      r.pe = pe
      if (r.t1 !== undefined) {
        clearTimeout(r.timer)
        send(r)
      }
      return
    }
}

function send(r: Req): void {
  const i = open.indexOf(r)
  if (i < 0) return
  open.splice(i, 1)
  const a = cur
  if (!a || !take(net, MAX_REQS, 'requests')) return
  const pe = r.pe
  const o = origin()
  const q: NetworkRequest = {
    url: cleanUrl(r.url, a.keep),
    method: r.method,
    initiatorType: r.type,
    status: r.status,
    startTime: ms(o + (pe ? pe.startTime : r.t0)),
    endTime: ms(o + (pe && pe.responseEnd > 0 ? pe.responseEnd : r.t1!)),
  }
  if (r.error) q.error = r.error
  if (pe) fill(q, pe)
  a.push(plugin(NETWORK_PLUGIN, { requests: [q] }))
}

/** Runs a callback the page's own code triggers: nothing it throws may reach the page. */
const safe =
  <A extends unknown[]>(where: string, f: (...a: A) => void) =>
  (...a: A): void => {
    try {
      f(...a)
    } catch (e) {
      if (cur) cur.report(where, e)
    }
  }

function wrapNetwork(): void {
  const w = window
  const F = w.fetch
  if (typeof F === 'function')
    w.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
      let r: Req | null = null
      safe('inspect.fetch', () => {
        const req = typeof Request !== 'undefined' && input instanceof Request ? input : null
        r = begin(req ? req.url : input, (init && init.method) || (req && req.method), 'fetch')
      })()
      const p = F.apply(this, arguments as unknown as [RequestInfo | URL, RequestInit?])
      const rr = r as Req | null
      if (!rr || !p || typeof p.then !== 'function') return p
      // the page gets a promise that settles as fetch's did: a failure nobody handles still reaches the page's
      // unhandledrejection (an error reporter's), as it would without us
      return p.then(
        (res: Response) => {
          safe('inspect.fetch', end)(rr, res.status)
          return res
        },
        (e: unknown) => {
          safe('inspect.fetch', end)(rr, 0, e instanceof Error && e.name === 'AbortError' ? 'aborted' : 'failed')
          throw e
        },
      )
    } as typeof fetch
  const X = typeof XMLHttpRequest !== 'undefined' ? XMLHttpRequest.prototype : null
  if (X) {
    const meta = new WeakMap<XMLHttpRequest, [unknown, unknown]>()
    // the request in flight on an XHR, and how it failed: its listeners go on once, however often the page reuses it
    const live = new WeakMap<XMLHttpRequest, { r: Req | null; err?: Req['error'] }>()
    const O = X.open
    const S = X.send
    X.open = function (this: XMLHttpRequest, m: string, u: string | URL) {
      meta.set(this, [m, u])
      return O.apply(this, arguments as unknown as Parameters<typeof O>)
    } as typeof O
    X.send = function (this: XMLHttpRequest) {
      safe('inspect.xhr', () => {
        const m = meta.get(this)
        const r = m && begin(m[1], m[0], 'xmlhttprequest')
        if (!r) return
        const x = this
        const had = live.get(x)
        if (had) {
          had.r = r
          had.err = undefined
          return
        }
        const l: { r: Req | null; err?: Req['error'] } = { r }
        live.set(x, l)
        const on = (t: string, v: Req['error']): void => x.addEventListener(t, () => (l.err = v))
        on('abort', 'aborted')
        on('error', 'failed')
        on('timeout', 'timeout')
        x.addEventListener(
          'loadend',
          safe('inspect.xhr', () => {
            const q = l.r
            if (!q) return
            l.r = null
            end(q, x.status, x.status ? undefined : l.err || 'failed')
          }),
        )
      })()
      return S.apply(this, arguments as unknown as Parameters<typeof S>)
    } as typeof S
  }
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      new PerformanceObserver(safe('inspect.timing', (l: PerformanceObserverEntryList) => {
        for (const e of l.getEntries()) entry(e as PerformanceResourceTiming)
      })).observe({ type: 'resource' })
    } catch (e) {
      if (cur) cur.report('inspect.timing', e) // requests still go out, without sizes and phases
    }
  }
}

const here = (u: URL | null): string => (u ? u.origin + u.pathname + u.hash : '')

/** The page's fetch and XHR from before capture started (its load), from the browser's buffer: once per page, only on
 *  the page the visitor landed on (an in-app navigation since, away from a blocked path say, leaves it alone) and only
 *  when the recording didn't wait for the visitor's consent. */
function sweep(a: InspectApi): void {
  if (swept || !a.fresh || typeof performance === 'undefined' || !performance.getEntriesByType) return
  swept = true
  const nav = performance.getEntriesByType('navigation')[0]
  if (!nav || here(abs(nav.name)) !== here(abs(location.href))) return
  const o = origin()
  const list: NetworkRequest[] = []
  for (const e of performance.getEntriesByType('resource') as PerformanceResourceTiming[]) {
    const u = e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest' ? abs(e.name) : null
    if (!u || own(u)) continue
    const q: NetworkRequest = { url: cleanUrl(e.name, a.keep), initiatorType: e.initiatorType as NetworkRequest['initiatorType'], startTime: ms(o + e.startTime), endTime: ms(o + e.responseEnd), isInitial: true }
    const st = (e as PerformanceResourceTiming & { responseStatus?: number }).responseStatus
    if (typeof st === 'number' && st > 0) q.status = st
    fill(q, e)
    list.push(q)
  }
  const keep = list.slice(-50).filter(() => take(net, MAX_REQS, 'requests'))
  if (keep.length) a.push(plugin(NETWORK_PLUGIN, { requests: keep }))
}

export function start(a: InspectApi): InspectHandle {
  cur = a
  scrub = a.scrub
  seg = a.seg
  if (a.console && !(wrapped & 1)) {
    wrapped |= 1
    wrapConsole()
  }
  if (a.network) {
    if (!(wrapped & 2)) {
      wrapped |= 2
      wrapNetwork()
    }
    safe('inspect.sweep', sweep)(a)
  }
  return {
    stop: safe('inspect.stop', () => {
      if (cur !== a) return
      for (const r of open.slice())
        if (r.t1 !== undefined) {
          clearTimeout(r.timer)
          send(r)
        }
      open = []
      cur = null
    }),
  }
}

/** Tests only: back to a page that never loaded the chunk (the wrappers stay, as they would). */
export function resetForTests(): void {
  cur = null
  open = []
  swept = false
  busy = false
  Object.assign(con, bucket())
  Object.assign(net, bucket())
}
