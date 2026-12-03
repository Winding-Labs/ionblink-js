// Anonymous id, person and session, in one stored record. A session ends after 30 minutes without activity or 24
// hours from its start; reset() also replaces the anonymous id. Activity is persisted at most every 5 s.

import type { CookieCodec, KV } from './storage'
import { now, uuid4, uuid7 } from './util'

export interface SessionState {
  /** anonymous id */
  a: string
  /** session id */
  s: string
  /** session start, ms */
  st: number
  /** last activity, ms */
  la: number
  /** person (identify id) */
  p?: string
}

const hex = (u: string): string => u.replace(/-/g, '')
const dash = (h: string): string => h.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')

/** The cookie for `storage: 'cookie'`: anonymous id, session id and last activity (seconds, base 36), about 80 bytes
 *  with its name. Never the person: each subdomain identifies on its own, and the shared anonymous id joins them. */
export const sessionCookie: CookieCodec<SessionState> = {
  pack: (v) => hex(v.a) + '.' + hex(v.s) + '.' + Math.floor(v.la / 1000).toString(36),
  unpack: (c, l) => {
    const m = /^([0-9a-f]{32})\.([0-9a-f]{32})\.([0-9a-z]{1,9})$/.exec(c)
    if (!m) return l
    const same = !!l && hex(l.s) === m[2]
    // a session id is a UUIDv7 of its start: the first 48 bits are the start time in ms
    const r: SessionState = { a: dash(m[1]!), s: dash(m[2]!), st: same ? l!.st : parseInt(m[2]!.slice(0, 12), 16), la: Math.max(parseInt(m[3]!, 36) * 1000, same ? l!.la : 0) }
    if (l && l.p && hex(l.a) === m[1]) r.p = l.p
    return r
  },
}

export const IDLE_MS = 30 * 60 * 1000
export const MAX_MS = 24 * 60 * 60 * 1000

export interface Session {
  /** The current state without checking expiry (for passive events that must not start a session). */
  peek(): SessionState
  /** False when the session has ended by `t` (another tab may have kept it alive: storage is read again). Never
   *  rotates or extends: passive events check it so they don't reopen an ended visit. */
  live(t: number): boolean
  /** Activity: rotates if expired, then extends. True when this call started a new session. */
  touch(t?: number): boolean
  /** New anonymous id and session; the person is forgotten. */
  reset(t?: number): SessionState
  setPerson(id: string | undefined): void
}

const valid = (x: unknown): x is SessionState => {
  const o = x as SessionState | null
  return !!o && typeof o.a === 'string' && typeof o.s === 'string' && typeof o.st === 'number' && typeof o.la === 'number'
}

export const expired = (x: SessionState, t: number): boolean => t - x.la > IDLE_MS || t - x.st > MAX_MS || t < x.st - 60000

/** `onEnd` runs with the old state before a rotation or reset, so queued events can still go under the old ids. */
export function createSession(store: KV<SessionState>, clock: () => number = now, onEnd?: (old: SessionState) => void): Session {
  let saved = 0
  const fresh = (t: number, a: string = uuid4(), p?: string): SessionState => (p ? { a, s: uuid7(t), st: t, la: t, p } : { a, s: uuid7(t), st: t, la: t })
  const save = (t: number): void => {
    store.set(cur)
    saved = t
  }

  const t0 = clock()
  const init = store.get()
  let cur: SessionState = valid(init) && !expired(init, t0) ? init : fresh(t0, valid(init) ? init.a : undefined, valid(init) ? init.p : undefined)
  if (cur !== init) save(t0)

  function live(t: number): boolean {
    if (!expired(cur, t)) return true
    const other = store.get(true) // another tab may have kept the session alive
    if (valid(other) && other.a === cur.a && !expired(other, t)) {
      cur = other
      return true
    }
    return false
  }

  function check(t: number): boolean {
    if (live(t)) return false
    onEnd && onEnd(cur)
    cur = fresh(t, cur.a, cur.p)
    save(t)
    return true
  }

  return {
    peek: () => cur,
    live,
    touch(t = clock()) {
      const rotated = check(t)
      if (t > cur.la) cur.la = t
      if (rotated || t - saved > 5000) save(t)
      return rotated
    },
    reset(t = clock()) {
      onEnd && onEnd(cur)
      cur = fresh(t)
      save(t)
      return cur
    },
    setPerson(id) {
      if (id) cur.p = id
      else delete cur.p
      save(clock())
    },
  }
}
