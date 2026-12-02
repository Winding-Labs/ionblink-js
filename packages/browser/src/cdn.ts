// The CDN build (`https://cdn.ionblink.com/sdk/v1.js`, or pinned: `/sdk/<version>/ionblink.min.js`; IIFE). It
// starts itself from its script tag (`<script src=".../sdk/v1.js" data-key="ib_pk_…" async>`) or from the inline
// snippet's queue, and loads its lazy chunks (extras, replay) from its own directory with Subresource Integrity, so a
// pinned URL stays pinned and a first-party proxy keeps everything same-origin. The replay chunk loads the inspector
// chunk the same way (replay-cdn.ts), so the core carries nothing of it.

import { createIonBlink, DEFAULT_API } from './core'
import type { ConsentChoice, InitOptions, IonBlink } from './types'
import { isMode } from './consent'
import { report } from './util'

declare const __IB_CHUNK_X__: string
declare const __IB_CHUNK_X_SRI__: string
declare const __IB_CHUNK_R__: string
declare const __IB_CHUNK_R_SRI__: string

type Call = [string, unknown[], number]
interface Stub {
  _q?: Call[]
  _k?: string
  _o?: InitOptions
  [m: string]: unknown
}

const w = window as unknown as { ionblink?: Stub | IonBlink; __ionblink_chunk?: (n: string, fn: unknown) => void }
const cur = document.currentScript as HTMLScriptElement | null
const src = cur && cur.src ? cur.src : ''
const CDN = 'https://cdn.ionblink.com/'
const base = src ? src.slice(0, src.lastIndexOf('/') + 1) : CDN + 'sdk/'
const nonce = cur ? cur.nonce : ''

const wait: Record<string, (fn: unknown) => void> = {}
const loaded: Record<string, Promise<unknown>> = {}
w.__ionblink_chunk = (n, fn) => {
  const r = wait[n]
  if (r) r(fn)
}

function chunk<T>(name: string, file: string, sri: string): Promise<T> {
  const p = loaded[name]
  if (p) return p as Promise<T>
  const np = new Promise<unknown>((res, rej) => {
    wait[name] = res
    const s = document.createElement('script')
    s.async = true
    s.src = base + file
    if (sri) {
      s.integrity = sri
      s.crossOrigin = 'anonymous'
    }
    if (nonce) s.nonce = nonce
    s.onerror = () => {
      delete loaded[name]
      rej(new Error('chunk failed to load (network, CSP or integrity): ' + s.src))
    }
    ;(document.head || document.documentElement).appendChild(s)
  })
  loaded[name] = np
  return np as Promise<T>
}

function boot(): void {
  const ib = createIonBlink({
    dist: 'cdn',
    loadX: () => chunk('x', __IB_CHUNK_X__, __IB_CHUNK_X_SRI__),
    loadReplay: () => chunk('r', __IB_CHUNK_R__, __IB_CHUNK_R_SRI__),
  })
  const existing = w.ionblink as Stub | undefined
  const stub = existing && Array.isArray(existing._q) ? existing : null
  if (existing && !stub) return // the npm build or another copy already runs on this page
  const opts: InitOptions = { ...(stub && stub._o) }
  const attr = (n: string): string | null => (cur ? cur.getAttribute('data-' + n) : null)
  const host = attr('api-host')
  if (host) opts.apiHost = host
  const mode = attr('mode')
  if (isMode(mode)) opts.mode = mode
  const rc = attr('require-consent')
  if (rc !== null) opts.requireConsent = rc !== 'false'
  if (!opts.apiHost && src && src.indexOf(DEFAULT_API + '/') !== 0 && src.indexOf(CDN) !== 0 && src.lastIndexOf('/sdk/') > 0) {
    // served through a first-party proxy (/ib/sdk/v1.js): send batches to the same place the script came from
    opts.apiHost = src.slice(0, src.lastIndexOf('/sdk/'))
  }
  const q: Call[] = (stub && stub._q) || []
  // the stub's methods become the real ones, so code that kept a reference to the stub keeps working
  const target = (stub || {}) as Record<string, unknown>
  for (const k of Object.keys(ib)) target[k] = (ib as unknown as Record<string, unknown>)[k]
  w.ionblink = target as unknown as IonBlink
  let last: Call | undefined
  let initCall: Call | undefined
  for (const c of q) {
    if (c[0] === 'consent') last = c
    else if (c[0] === 'init' && !initCall) initCall = c
  }
  // the last queued consent() goes first, before init: it becomes the stored choice, so nothing it forbids starts,
  // and a denial queued after an event still wins
  if (last) ib.consent(last[1][0] as ConsentChoice)
  const key = attr('key') || (stub && stub._k) || (initCall ? String(initCall[1][0]) : '')
  if (key) ib.init(key, { ...opts, ...(initCall && (initCall[1][1] as InitOptions)) })
  for (const c of q) {
    // every public method guards itself; queued events keep the time they were made
    const fn = (ib as unknown as Record<string, (...a: unknown[]) => unknown>)[c[0]]
    if (c[0] !== 'init' && c[0] !== 'consent' && typeof fn === 'function') fn.apply(ib, c[0] === 'event' ? [c[1][0], c[1][1], c[2]] : c[1])
  }
  if (stub) stub._q = []
}

try {
  boot()
} catch (e) {
  report('boot', e)
}
