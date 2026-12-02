// Small helpers shared by every module. Nothing here touches the DOM at import time.

declare const __IB_VERSION__: string
export const VERSION: string = typeof __IB_VERSION__ === 'string' ? __IB_VERSION__ : '0.0.0-dev'

export const now = (): number => Date.now()

function rnd(n: number): Uint8Array {
  const a = new Uint8Array(n)
  const c = typeof crypto !== 'undefined' ? crypto : undefined
  if (c && c.getRandomValues) c.getRandomValues(a)
  else for (let i = 0; i < n; i++) a[i] = (Math.random() * 256) | 0
  return a
}

function fmt(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i < 16; i++) {
    s += (b[i]! + 256).toString(16).slice(1)
    if (i === 3 || i === 5 || i === 7 || i === 9) s += '-'
  }
  return s
}

/** UUIDv4 (anonymous ids). */
export function uuid4(): string {
  const b = rnd(16)
  b[6] = (b[6]! & 0x0f) | 0x40
  b[8] = (b[8]! & 0x3f) | 0x80
  return fmt(b)
}

/** UUIDv7 (sessions, windows, batches): a 48-bit millisecond timestamp, then random bits. */
export function uuid7(ms: number = now()): string {
  const b = rnd(16)
  for (let i = 5; i >= 0; i--) {
    b[i] = ms % 256
    ms = Math.floor(ms / 256)
  }
  b[6] = (b[6]! & 0x0f) | 0x70
  b[8] = (b[8]! & 0x3f) | 0x80
  return fmt(b)
}

/** FNV-1a, 32 bit. Deterministic sampling and short storage-key suffixes. */
export function fnv1a(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0
  return h
}

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)

// -------------------------------------------------------------------------------------------------------------
// Errors and main-thread cost. Every listener and public method runs inside guard(): a failure never reaches the
// host page; it is counted and reported once per page as `$sdk_error` (core sets the reporter).
// -------------------------------------------------------------------------------------------------------------

export const perf = { total: 0, max: 0, over4: 0, over50: 0, errors: 0 }

type Reporter = (where: string, err: unknown) => void
let reporter: Reporter | null = null
export function setReporter(r: Reporter | null): void {
  reporter = r
}
/** A lazy chunk built separately (CDN) has its own copy of this module: it borrows the core's reporter. */
export const hasReporter = (): boolean => reporter !== null

export function report(where: string, err: unknown): void {
  perf.errors++
  if (!reporter) return
  const r = reporter
  reporter = null // a failing reporter must not recurse
  try {
    r(where, err)
  } catch (e) {
    perf.errors++ // counted; nothing else can be done without risking the host page
  } finally {
    reporter = r
  }
}

const pnow = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now())

export function tick(ms: number): void {
  perf.total += ms
  if (ms > perf.max) perf.max = ms
  if (ms > 4) perf.over4++
  if (ms > 50) perf.over50++
}

/** Wraps a function: times it, and catches and reports anything it throws. */
export function guard<A extends unknown[], R>(where: string, fn: (...a: A) => R): (...a: A) => R | undefined {
  return function (this: unknown, ...a: A): R | undefined {
    const t0 = pnow()
    try {
      return fn.apply(this, a)
    } catch (e) {
      report(where, e)
      return undefined
    } finally {
      tick(pnow() - t0)
    }
  }
}

/** Runs at idle (requestIdleCallback with a timeout; a timer where it is missing, e.g. Safari). */
export function idle(fn: () => void, timeout = 3000): void {
  const w = typeof window !== 'undefined' ? (window as unknown as { requestIdleCallback?: (cb: () => void, o: { timeout: number }) => number }) : undefined
  if (w && w.requestIdleCallback) w.requestIdleCallback(fn, { timeout })
  else setTimeout(fn, 1)
}
