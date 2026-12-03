// Delivery: one request in flight per lane, gzip through CompressionStream when available, retry with backoff,
// split on 413, stop on 401/403, sendBeacon when the page is hidden or left (never offline), and an offline queue that survives
// the page (IndexedDB). A beacon the browser took stays queued until CONFIRM_MS later, when a page that wasn't frozen
// meanwhile drops it; after a freeze it goes again by fetch (ingest keeps one copy per batch id).
// Everything environment-specific is injected so the logic is testable.

import { LIMITS, type BatchAnswer, type ReplayChunk, type WebBatch } from './protocol'
import { report } from './util'

export type Outgoing = WebBatch | ReplayChunk

export interface Res {
  /** HTTP status; 0 for a network error. */
  status: number
  /** Retry-After, seconds. */
  retryAfter?: number
  answer?: BatchAnswer
}

export interface StoredItem {
  b: Outgoing
  /** created, ms */
  c: number
  /** handed to sendBeacon at, ms: not yet confirmed */
  s?: number
}

/** The offline queue, shared by the site's tabs: a page owns the records it writes (idb.ts). */
export interface QueueStore {
  put(id: string, rec: StoredItem): void
  del(id: string): void
  /** The records whose page is gone (left, or stopped beating), made this page's. */
  all(): Promise<StoredItem[]>
  clear(): void
  /** This page is alive and holds records: other pages leave them alone. */
  beat(): void
  /** This page is leaving: its records are the next page's. */
  gone(): void
  /** Before a stored batch goes: false when another page took it (or confirmed it); else no longer marked beaconed. */
  take(id: string): Promise<boolean>
}

export interface TransportDeps {
  url(b: Outgoing, gzipped: boolean): string
  send(url: string, body: string | Uint8Array, keepalive: boolean): Promise<Res>
  beacon?(url: string, body: string): boolean
  gzip?: ((s: string) => Promise<Uint8Array>) | null
  now(): number
  schedule(fn: () => void, ms: number): unknown
  random?(): number
  store?: QueueStore | null
  /** Split a batch into two (over `maxBody`, or a 413), or null when it can't be split. */
  split?(b: Outgoing): [Outgoing, Outgoing] | null
  /** Body cap in bytes as sent; a bigger splittable batch is split before sending, one that can't be split (a big full
   *  snapshot) is sent as it is and ingest spills it to R2. Default LIMITS.maxBody. */
  maxBody?: number
  onAnswer?(a: BatchAnswer, b: Outgoing): void
  onStop?(status: number): void
}

interface Item {
  b: Outgoing
  c: number
  tries: number
  at: number
  flying: boolean
  /** The request is out (past compression); pagehide must not beacon it again. */
  sent?: boolean
  /** The running send, so flush() can wait for it. */
  p?: Promise<void>
  stored: boolean
  /** Handed to sendBeacon at, ms (`at` is Infinity meanwhile): confirmed or sent again CONFIRM_MS later. */
  bt?: number
}

export const MAX_TRIES = 8
export const MAX_AGE_MS = 24 * 60 * 60 * 1000
/** A beacon is confirmed this long after it when the page wasn't frozen meanwhile (no `freeze`, and the timer fired
 *  within 2 × CONFIRM_MS). Android Chrome takes beacons offline or about to freeze and drops them (IonCipher,
 *  2026-12-02: 16 events batches and 6 replay chunks, one with the restart's full snapshot): after a freeze the batch
 *  goes again by fetch. A response can't tell: one that comes soon after a page returns from a freeze proves nothing
 *  about beacons from before it. */
export const CONFIRM_MS = 5000
/** While it holds stored records a page beats this often, so other pages leave them alone (idb.ts OWNER_MS). */
export const BEAT_MS = 4000

const offline = (): boolean => typeof navigator !== 'undefined' && navigator.onLine === false

/** 2 s × 2^(n-1) with ±50% jitter, capped at 5 minutes; Retry-After wins when present. */
export function backoff(tries: number, retryAfter?: number, random: () => number = Math.random): number {
  if (retryAfter !== undefined && isFinite(retryAfter) && retryAfter >= 0) return Math.min(retryAfter * 1000, 600000)
  const base = Math.min(2000 * Math.pow(2, Math.max(0, tries - 1)), 300000)
  return Math.round(base * (0.5 + random()))
}

export interface Transport {
  enqueue(b: Outgoing): void
  /** Sends what is due; resolves when this round's requests (and any already in flight) finish. Never rejects. */
  pump(): Promise<void>
  /** Page hidden or left: hand everything not already on the wire to sendBeacon, uncompressed; what the browser
   *  refuses (over its keepalive quota, or over maxBody), and everything while offline, goes to the offline queue and
   *  stays queued here. What it takes stays in both, marked, until a 2xx confirms it (CONFIRM_MS). */
  beaconAll(): void
  /** Re-queue batches a previous page left in the offline queue. */
  restore(): Promise<void>
  /** Plugs in the offline queue once it is available (it ships in the lazy extras chunk) and restores from it. */
  attach(store: QueueStore | null): void
  /** Consent withdrawn: forget everything queued, in memory and on disk. */
  clear(): void
  hold(on: boolean): void
  stats(): { queued: number; bytes: number; dropped: number; stopped: boolean }
}

export function createTransport(d: TransportDeps): Transport {
  let q: Item[] = []
  let stopped = false
  let held = false
  let bytes = 0
  let dropped = 0
  let wake: number | null = null
  const busy: Record<string, boolean> = {}
  const rand = d.random || Math.random
  const maxBody = d.maxBody || LIMITS.maxBody
  const halve = (it: Item): boolean => {
    const halves = d.split ? d.split(it.b) : null
    if (!halves) return false
    remove(it)
    q.unshift(...halves.map((b) => ({ b, c: it.c, tries: 0, at: 0, flying: false, stored: false })))
    return true
  }

  const remove = (it: Item): void => {
    const i = q.indexOf(it)
    if (i >= 0) q.splice(i, 1)
    if (it.stored && d.store) d.store.del(it.b.batch)
  }
  /** Into the offline queue, once; again with `s` when a beacon took it. */
  const store = (it: Item, s?: number): void => {
    if (!d.store || (it.stored && !s)) return
    it.stored = true
    d.store.put(it.b.batch, { b: it.b, c: it.c, s })
    beating || beat()
  }
  let beating = false
  let froze = 0
  const beat = (): void => {
    beating = false
    if (stopped || !d.store || !q.some((x) => x.stored)) return
    d.store.beat()
    beating = true
    d.schedule(beat, BEAT_MS)
  }
  /** The page wasn't frozen since the beacon: it went (or the page is leaving now, when a beacon goes from the browser). */
  const fine = (x: Item, t: number): boolean => froze < x.bt! && t - x.bt! <= 2 * CONFIRM_MS
  const confirm = (): void => {
    const t = d.now()
    for (const x of q.slice())
      if (x.bt && t - x.bt >= CONFIRM_MS) {
        if (fine(x, t)) remove(x)
        else {
          // frozen since: send it again, if it is still this page's (another page takes the records of one that stopped
          // beating, and sends them) and so no longer marked beaconed
          x.bt = 0
          const go = (ok: boolean): void => {
            ok ? (x.at = 0) : ((x.stored = false), remove(x))
            void pump()
          }
          d.store ? d.store.take(x.b.batch).then(go) : go(true)
        }
      }
  }
  addEventListener('freeze', () => (froze = d.now()), true)
  // left, not into the back/forward cache (that freezes): its beacons go from the browser, past the page. Not a capture
  // listener, so it runs after the core's, which beacons what is left
  addEventListener('pagehide', (e) => {
    if (stopped || (e as PageTransitionEvent).persisted) return
    const t = d.now()
    for (const x of q.slice()) if (x.bt && fine(x, t)) remove(x)
    d.store && d.store.gone()
  })

  function handle(it: Item, res: Res, size: number): void {
    const s = res.status
    if (s >= 200 && s < 300) {
      bytes += size
      remove(it)
      if (res.answer && d.onAnswer) d.onAnswer(res.answer, it.b)
      return
    }
    if (s === 401 || s === 403) {
      // bad key, origin not allowed, or site off: stop for this page load and keep nothing
      stopped = true
      for (const x of q.slice()) remove(x)
      q = []
      d.onStop && d.onStop(s)
      return
    }
    if (s === 413) {
      // too big for ingest: split and retry. One item that can't be split is past ingest's caps (2 MB as sent on the
      // replay lane, where ingest spills bodies over 120 KB to R2 itself; 64 KB of events): dropped and counted
      if (!halve(it)) {
        remove(it)
        dropped++
      }
      return
    }
    if (s >= 400 && s < 500 && s !== 408 && s !== 429) {
      remove(it) // 400 and other client errors: the batch will never be accepted
      dropped++
      return
    }
    it.tries++ // 0 (network), 408, 429, 5xx
    if (it.tries >= MAX_TRIES) {
      store(it) // the next page load of this site tries again (within 24 h)
      const i = q.indexOf(it)
      if (i >= 0) q.splice(i, 1)
      return
    }
    it.at = d.now() + backoff(it.tries, res.retryAfter, rand)
    store(it)
  }

  async function send1(it: Item): Promise<void> {
    const lane = it.b.lane
    it.flying = true
    busy[lane] = true
    let size = 0
    let res: Res = { status: 0 }
    try {
      it.b.sent_at = d.now()
      const json = JSON.stringify(it.b)
      let body: string | Uint8Array = json
      let gz = false
      if (d.gzip && json.length >= 1024) {
        try {
          body = await d.gzip(json)
          gz = true
        } catch (e) {
          report('gzip', e) // send uncompressed; ingest accepts both
        }
      }
      size = typeof body === 'string' ? body.length : body.byteLength
      if (q.indexOf(it) < 0 || it.bt || (size > maxBody && halve(it))) {
        // beaconed at pagehide while compressing, or split: the halves go next, each under the cap
        it.flying = false
        busy[lane] = false
        return
      }
      it.sent = true
      // a keepalive fetch outlives the page; a plain one (a big full snapshot) dies with it, so it also waits in the
      // offline queue until it's through: the site's next page load sends it again (ingest keeps one copy per batch id)
      const keep = size < 60000 // browsers allow 64 KB of keepalive bodies in flight per page
      if (!keep) store(it)
      res = await d.send(d.url(it.b, gz), body, keep)
    } catch (e) {
      res = { status: 0 } // a network failure is retried; not an SDK error
    }
    it.flying = it.sent = false
    busy[lane] = false
    handle(it, res, size)
  }

  function arm(): void {
    let next = Infinity
    for (const it of q) if (!it.flying && it.at < next) next = it.at
    if (next === Infinity) return
    const ms = Math.max(0, next - d.now())
    if (wake !== null && wake <= next) return
    wake = next
    d.schedule(() => {
      wake = null
      void pump()
    }, ms)
  }

  function pump(): Promise<void> {
    // offline: no attempts (and no retries used up) until the browser says it is back; the core pumps on 'online'
    if (held || stopped || offline()) return Promise.resolve()
    const t = d.now()
    const runs: Promise<void>[] = []
    for (const it of q) {
      if (it.flying) {
        if (it.p) runs.push(it.p)
        continue
      }
      if (busy[it.b.lane] || it.at > t) continue
      runs.push((it.p = send1(it).then(() => pump())))
    }
    arm()
    return Promise.all(runs).then(() => undefined)
  }

  async function restore(): Promise<void> {
    if (!d.store) return
    const t = d.now()
    let recs: StoredItem[] = []
    try {
      recs = await d.store.all()
    } catch (e) {
      report('idb.all', e)
    }
    if (stopped || !d.store) return // consent was withdrawn while reading
    for (const r of recs) {
      if (!r || !r.b || typeof r.b.batch !== 'string') continue
      if (t - r.c > MAX_AGE_MS || q.some((x) => x.b.batch === r.b.batch)) {
        if (t - r.c > MAX_AGE_MS) d.store.del(r.b.batch)
        continue
      }
      // a beacon its page never confirmed goes again too
      q.push({ b: r.b, c: r.c, tries: 0, at: 0, flying: false, stored: true })
    }
    beating || beat()
    void pump()
  }

  return {
    enqueue(b) {
      if (stopped) return
      q.push({ b, c: d.now(), tries: 0, at: 0, flying: false, stored: false })
      void pump()
    },
    pump,
    beaconAll() {
      if (stopped || !d.beacon) return
      // events before replay: the browser lets 64 KB of keepalive bodies be in flight, and a replay chunk must not use
      // it up before the events batches (stable sort: each lane keeps its order)
      const late = (it: Item): number => +(it.b.lane !== 'events')
      // offline, the browser takes a beacon and drops it: the offline queue keeps it instead
      const off = offline()
      for (const it of q.slice().sort((a, b) => late(a) - late(b))) {
        // a fetch already carries it (a plain one is in the offline queue too), or a beacon waits to be confirmed
        if (it.sent || it.bt) continue
        it.b.sent_at = d.now()
        const json = JSON.stringify(it.b)
        if (!off && json.length <= maxBody && d.beacon(d.url(it.b, false), json)) {
          bytes += json.length
          it.at = Infinity
          store(it, (it.bt = d.now()))
        } else store(it)
      }
      d.schedule(confirm, CONFIRM_MS)
    },
    restore,
    attach(st) {
      d.store = st
      if (st && !held) void restore()
    },
    clear() {
      stopped = true // only on withdrawal: this transport never sends again
      q = []
      d.store && d.store.clear()
    },
    hold(on) {
      held = on
      if (!on) void pump()
    },
    stats: () => ({ queued: q.length, bytes, dropped, stopped }),
  }
}
