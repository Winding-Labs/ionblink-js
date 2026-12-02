// A fake phone for the client: a manual clock and timers, an in-memory KV that counts its calls, and a fetch that
// records requests and answers from a handler.

import { gunzipSync, gzipSync } from 'node:zlib'
import { createClient, type Env, type IonBlinkClient, type KV, type Options } from '../src/client'
import type { RemoteConfig } from '../src/protocol'
import type { ReplayNative } from '../src/replay'

export interface Req {
  url: string
  method: string
  headers: Record<string, string>
  body: any // eslint-disable-line @typescript-eslint/no-explicit-any
  bytes: number
}

export type Answer = number | { status: number; body?: string; retryAfter?: number } | 'network'

export class FakeKV implements KV {
  map = new Map<string, string>()
  gets: string[] = []
  sets: string[] = []
  removes: string[] = []
  async getItem(k: string) {
    this.gets.push(k)
    return this.map.has(k) ? this.map.get(k)! : null
  }
  async setItem(k: string, v: string) {
    this.sets.push(k)
    this.map.set(k, v)
  }
  async removeItem(k: string) {
    this.removes.push(k)
    this.map.delete(k)
  }
}

export interface Phone {
  c: IonBlinkClient
  reqs: Req[]
  /** Every URL fetched, config GETs included. */
  urls: string[]
  batches(): Req[]
  beacons(): Req[]
  t: { now: number }
  advance(ms: number): Promise<void>
  settle(): Promise<void>
  answer: (r: Req) => Answer
}

export const ticks = async (n = 8): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0))
}

/** The config GET's answer: a config, null (offline), 'hang' (never answers), or a function asked at each GET (it may
 *  return a promise, to hold the answer back). Read at each GET, so a test can change it between them. */
export type ConfigAnswer = Partial<RemoteConfig> | null | 'hang'

export function phone(
  o: { options?: Options; config?: ConfigAnswer | (() => ConfigAnswer | Promise<ConfigAnswer>); tz?: string; gzip?: boolean; start?: number; kv?: KV | null; key?: string; replay?: ReplayNative } = {},
): Phone {
  const t = { now: o.start ?? Date.UTC(2026, 11, 1, 12) }
  const timers: { at: number; fn: () => void; id: number }[] = []
  let nextId = 1
  const reqs: Req[] = []
  const urls: string[] = []
  const p: Phone = {
    c: null as unknown as IonBlinkClient,
    reqs,
    urls,
    batches: () => reqs.filter((r) => r.method === 'POST' && !r.url.includes('lane=basic') && !r.url.includes('lane=replay')),
    beacons: () => reqs.filter((r) => r.url.includes('lane=basic')),
    t,
    answer: () => 202,
    async advance(ms) {
      const end = t.now + ms
      for (;;) {
        timers.sort((a, b) => a.at - b.at)
        const due = timers[0]
        if (!due || due.at > end) break
        timers.shift()
        t.now = Math.max(t.now, due.at)
        due.fn()
        await ticks()
      }
      t.now = end
      await ticks()
    },
    async settle() {
      await ticks()
      await p.c.ready()
      await ticks(12)
    },
  }
  const env: Env = {
    async fetch(url, init) {
      urls.push(url)
      if (url.includes('/v1/config/')) {
        const asked = typeof o.config === 'function' ? await o.config() : o.config
        const cfg = asked === undefined ? { region_requires_consent: false, replay: { sample: 0 }, kill: false } : asked
        if (cfg === null) throw new Error('offline')
        if (cfg === 'hang') return new Promise(() => {}) // never answers
        return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(cfg) }
      }
      const raw = init.body
      const gz = init.headers['Content-Encoding'] === 'gzip'
      const text = raw === undefined ? '' : typeof raw === 'string' ? raw : gunzipSync(raw).toString()
      const r: Req = { url, method: init.method, headers: init.headers, body: text ? JSON.parse(text) : undefined, bytes: typeof raw === 'string' ? Buffer.byteLength(raw) : raw ? raw.byteLength : 0 }
      void gz
      reqs.push(r)
      const a = p.answer(r)
      if (a === 'network') throw new Error('network down')
      const status = typeof a === 'number' ? a : a.status
      const body = typeof a === 'number' ? '{}' : a.body || ''
      const ra = typeof a === 'number' ? undefined : a.retryAfter
      return { status, headers: { get: (n: string) => (n === 'retry-after' && ra !== undefined ? String(ra) : null) }, text: async () => body }
    },
    now: () => t.now,
    context: () => ({
      app: { id: 'com.example.app', name: 'Example', version: '1.2.0', build: '42', runtime: 'react-native' },
      os: { name: 'iOS', version: '19.1' },
      device: { model: 'iPhone17,3', manufacturer: 'Apple', kind: 'phone', screen: { w: 402, h: 874, scale: 3 } },
      locale: 'en-US',
      timezone: o.tz ?? 'America/Los_Angeles',
    }),
    timezone: () => o.tz ?? 'America/Los_Angeles',
    automation: () => ({}),
    gzip: o.gzip ? async (s: string) => new Uint8Array(gzipSync(s)) : null,
    setTimeout(fn, ms) {
      const id = nextId++
      timers.push({ at: t.now + ms, fn, id })
      return id
    },
    clearTimeout(h) {
      const i = timers.findIndex((x) => x.id === h)
      if (i >= 0) timers.splice(i, 1)
    },
    random: () => 0.5,
    replay: o.replay ?? null,
    platform: 'ios',
  }
  p.c = createClient(env)
  p.c.init(o.key ?? 'ib_pk_test', { storage: o.kv === undefined ? new FakeKV() : o.kv, ...o.options })
  return p
}

export const names = (rs: Req[]): string[] => rs.flatMap((r) => (r.body.events as { e: string }[]).map((e) => e.e))
