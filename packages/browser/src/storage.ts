// First-party storage: one localStorage key per site key (plus, only with `storage: 'cookie'`, a cookie of about 80
// bytes so subdomains share the visitor), one sessionStorage key per tab. No cookie by default. `basic` and `off` never construct a store. `hold` keeps writes in memory until the
// capture mode is confirmed (first visit, before remote config answers), so a later "consent required" leaves no trace.

import { report } from './util'

export interface KV<T> {
  /** The stored value (read once and cached; `fresh` re-reads, to see another tab's writes). */
  get(fresh?: boolean): T | null
  set(v: T | null): void
  /** While on, writes stay in memory (reads see them); turning it off writes the latest value. */
  hold(on: boolean): void
}

type Kind = 'local' | 'session' | 'cookie' | 'memory'

function area(kind: Kind): Storage | null {
  try {
    const s = kind === 'session' ? window.sessionStorage : window.localStorage
    return s || null
  } catch (e) {
    report('storage', e) // storage blocked (privacy settings): memory only
    return null
  }
}

function readCookie(name: string): string | null {
  const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'))
  return m ? decodeURIComponent(m[1]!) : null
}

/** How a value becomes a cookie and back (the cookie wins over localStorage when both exist). */
export interface CookieCodec<T> {
  pack(v: T): string
  unpack(c: string, local: T | null): T | null
}

export function kv<T>(name: string, kind: Kind, cookieDomain?: string, codec?: CookieCodec<T>): KV<T> {
  let mem: T | null = null
  let held = false
  let loaded = false
  const st = kind === 'memory' ? null : area(kind === 'cookie' ? 'local' : kind)

  function write(v: T | null): void {
    const s = v === null ? null : JSON.stringify(v)
    try {
      if (st) {
        if (s === null) st.removeItem(name)
        else st.setItem(name, s)
      }
      if (codec) {
        const tail = '; path=/; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '') + (cookieDomain ? '; domain=' + cookieDomain : '')
        document.cookie = name + '=' + (v === null ? '; max-age=0' : codec.pack(v) + '; max-age=31536000') + tail
      }
    } catch (e) {
      report('storage.write', e) // quota or blocked: the in-memory copy still works for this page
    }
  }

  return {
    get(fresh) {
      if (loaded && (!fresh || held)) return mem
      loaded = true
      try {
        const raw = st ? st.getItem(name) : null
        mem = raw ? (JSON.parse(raw) as T) : null
        const c = codec && readCookie(name)
        if (c) mem = codec!.unpack(c, mem)
      } catch (e) {
        report('storage.read', e) // a malformed value means start fresh
        mem = null
      }
      return mem
    },
    set(v) {
      mem = v
      loaded = true
      if (!held) write(v)
    },
    hold(on) {
      if (held && !on) write(mem)
      held = on
    },
  }
}

/** Removes every key this SDK may have written for a site (consent withdrawn). */
export function wipe(names: string[], cookieDomain?: string): void {
  const ls = area('local')
  const ss = area('session')
  for (const n of names) {
    try {
      ls && ls.removeItem(n)
      ss && ss.removeItem(n)
      if (document.cookie.indexOf(n + '=') >= 0) document.cookie = n + '=; max-age=0; path=/' + (cookieDomain ? '; domain=' + cookieDomain : '')
    } catch (e) {
      report('storage.wipe', e)
    }
  }
}
