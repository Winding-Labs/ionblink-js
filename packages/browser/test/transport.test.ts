import { describe, expect, test } from 'bun:test'
import { gunzipSync, gzipSync } from 'node:zlib'
import { backoff, CONFIRM_MS, createTransport, MAX_TRIES, type Outgoing, type QueueStore, type Res, type StoredItem, type TransportDeps } from '../src/transport'
import type { WebBatch } from '../src/protocol'

let n = 0
function batch(events = 1, pad = 0): WebBatch {
  n++
  return {
    v: 1, batch: 'b' + n, sent_at: 0, sdk: { name: 'ionblink-web', v: 'test' }, anon: 'a', session: 's', window: 'w', seq: n,
    lane: 'events', mode: 'full',
    events: Array.from({ length: events }, (_, i) => ({ t: i, e: 'e' + i, p: pad ? { pad: 'x'.repeat(pad) } : undefined })) as WebBatch['events'],
  }
}

/** An in-memory offline queue, as IndexedDB holds it (a copy per put). */
function memStore() {
  const stored: Record<string, StoredItem> = {}
  const store: QueueStore = {
    put: (id, r) => (stored[id] = { ...r }),
    del: (id) => delete stored[id],
    all: async () => Object.values(stored),
    clear: () => Object.keys(stored).forEach((k) => delete stored[k]),
  }
  return { store, stored }
}

/** A fake clock and network: `answer` decides each response; timers run when the test advances the clock. */
function harness(over: Partial<TransportDeps> = {}, answer: (b: Outgoing, n: number) => Res = () => ({ status: 202 })) {
  let clock = 1_000_000
  const timers: { at: number; fn: () => void }[] = []
  const sent: { url: string; b: Outgoing; size: number; gz: boolean }[] = []
  const beacons: { url: string; body: string }[] = []
  const deps: TransportDeps = {
    url: (b, gz) => `/v1/batch?lane=${b.lane}${gz ? '&z=gzip' : ''}`,
    send: async (url, body) => {
      const json = typeof body === 'string' ? body : gunzipSync(body).toString()
      const b = JSON.parse(json) as Outgoing
      sent.push({ url, b, size: typeof body === 'string' ? body.length : body.byteLength, gz: typeof body !== 'string' })
      return answer(b, sent.length)
    },
    beacon: (url, body) => {
      beacons.push({ url, body })
      return true
    },
    gzip: async (s) => new Uint8Array(gzipSync(s)),
    now: () => clock,
    schedule: (fn, ms) => timers.push({ at: clock + ms, fn }),
    random: () => 0.5,
    ...over,
  }
  const t = createTransport(deps)
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
  }
  const advance = async (ms: number): Promise<void> => {
    clock += ms
    for (const tm of timers.splice(0)) if (tm.at <= clock) tm.fn()
    else timers.push(tm)
    await settle()
  }
  return { t, sent, beacons, settle, advance, timers }
}

describe('backoff', () => {
  test('2 s doubling with ±50% jitter, capped at 5 minutes; Retry-After wins', () => {
    expect(backoff(1, undefined, () => 0.5)).toBe(2000)
    expect(backoff(2, undefined, () => 0.5)).toBe(4000)
    expect(backoff(3, undefined, () => 0)).toBe(4000)
    expect(backoff(3, undefined, () => 0.999)).toBeLessThan(12000)
    expect(backoff(30, undefined, () => 0.5)).toBe(300000)
    expect(backoff(1, 7, () => 0.5)).toBe(7000)
  })
})

describe('transport', () => {
  test('sends gzipped bodies over 1 KB, plain below', async () => {
    const h = harness()
    h.t.enqueue(batch(1))
    h.t.enqueue(batch(1, 3000))
    await h.settle()
    await h.settle()
    expect(h.sent.map((s) => s.gz)).toEqual([false, true])
    expect(h.sent[1]!.url).toContain('z=gzip')
  })

  test('one request in flight per lane: the second batch waits for the first', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let calls = 0
    const h = harness({
      send: async () => {
        calls++
        await gate
        return { status: 202 }
      },
    })
    h.t.enqueue(batch())
    h.t.enqueue(batch())
    await h.settle()
    expect(calls).toBe(1)
    release()
    await h.settle()
    await h.settle()
    expect(calls).toBe(2)
  })

  test('5xx retries with backoff and keeps the batch; 2xx removes it', async () => {
    const h = harness({}, (_b, i) => (i === 1 ? { status: 503 } : { status: 202 }))
    h.t.enqueue(batch())
    await h.settle()
    expect(h.sent.length).toBe(1)
    expect(h.t.stats().queued).toBe(1)
    await h.advance(1999)
    expect(h.sent.length).toBe(1)
    await h.advance(1)
    expect(h.sent.length).toBe(2)
    expect(h.t.stats().queued).toBe(0)
    expect(h.sent[0]!.b.batch).toBe(h.sent[1]!.b.batch) // same batch id: the server dedupes
  })

  test('429 obeys Retry-After', async () => {
    const h = harness({}, (_b, i) => (i === 1 ? { status: 429, retryAfter: 30 } : { status: 202 }))
    h.t.enqueue(batch())
    await h.settle()
    await h.advance(29_000)
    expect(h.sent.length).toBe(1)
    await h.advance(1_000)
    expect(h.sent.length).toBe(2)
  })

  test(`gives up after ${MAX_TRIES} tries but leaves the batch in the offline queue`, async () => {
    const { store, stored } = memStore()
    const h = harness({ store }, () => ({ status: 0 }))
    h.t.enqueue(batch())
    await h.settle()
    for (let i = 0; i < MAX_TRIES; i++) await h.advance(400_000)
    expect(h.sent.length).toBe(MAX_TRIES)
    expect(h.t.stats().queued).toBe(0)
    expect(Object.keys(stored).length).toBe(1)
  })

  test('400 drops the batch; 401 stops sending for the page and clears the queue', async () => {
    const h = harness({}, (_b, i) => (i === 1 ? { status: 400 } : { status: 401 }))
    h.t.enqueue(batch())
    await h.settle()
    expect(h.t.stats()).toMatchObject({ queued: 0, dropped: 1, stopped: false })
    h.t.enqueue(batch())
    await h.settle()
    expect(h.t.stats().stopped).toBe(true)
    h.t.enqueue(batch())
    await h.settle()
    expect(h.sent.length).toBe(2)
  })

  test('413 splits the batch in two', async () => {
    let k = 0
    const split = (b: Outgoing): [Outgoing, Outgoing] | null => {
      const e = (b as WebBatch).events
      if (e.length < 2) return null
      const m = e.length >> 1
      return [{ ...(b as WebBatch), events: e.slice(0, m) }, { ...(b as WebBatch), batch: b.batch + '-' + ++k, events: e.slice(m) }]
    }
    const h = harness({ split }, (b, i) => (i === 1 ? { status: 413 } : { status: 202 }))
    h.t.enqueue(batch(10))
    for (let i = 0; i < 4; i++) await h.settle()
    expect(h.sent.map((s) => (s.b as WebBatch).events.length)).toEqual([10, 5, 5])
  })

  test('a body over the 60 KB cap is split before it is sent; nothing over the cap goes out', async () => {
    let k = 0
    const split = (b: Outgoing): [Outgoing, Outgoing] | null => {
      const e = (b as WebBatch).events
      if (e.length < 2) return null
      const m = e.length >> 1
      return [{ ...(b as WebBatch), events: e.slice(0, m) }, { ...(b as WebBatch), batch: b.batch + '-' + ++k, events: e.slice(m) }]
    }
    // random-ish strings so gzip can't shrink them much: ~200 KB of payload
    const big = batch(0)
    big.events = Array.from({ length: 40 }, (_, i) => ({ t: i, e: 'x', p: { r: crypto.getRandomValues(new Uint8Array(3800)).join('') } })) as WebBatch['events']
    const h = harness({ split })
    h.t.enqueue(big)
    for (let i = 0; i < 30; i++) await h.settle()
    expect(h.sent.length).toBeGreaterThan(1)
    for (const s of h.sent) expect(s.size).toBeLessThanOrEqual(60 * 1024)
    expect(h.sent.reduce((n, s) => n + (s.b as WebBatch).events.length, 0)).toBe(40)
  })

  test('the 202 answer reaches onAnswer (flush_s and replay off)', async () => {
    const answers: unknown[] = []
    const h = harness({ onAnswer: (a) => answers.push(a) }, () => ({ status: 202, answer: { flush_s: 30, replay: 'off' } }))
    h.t.enqueue(batch())
    await h.settle()
    expect(answers).toEqual([{ flush_s: 30, replay: 'off' }])
  })

  test('pagehide beacons every batch not already on the wire, including one still compressing', async () => {
    let unblock!: () => void
    const slow = new Promise<void>((r) => (unblock = r))
    const h = harness({
      gzip: async (s) => {
        await slow
        return new Uint8Array(gzipSync(s))
      },
    })
    const b = batch(1, 3000) // > 1 KB: compressing, not on the wire yet
    h.t.enqueue(b)
    await h.settle()
    h.t.beaconAll()
    expect(h.beacons.length).toBe(1)
    expect(JSON.parse(h.beacons[0]!.body).batch).toBe(b.batch)
    expect(h.beacons[0]!.url).not.toContain('z=gzip') // beacons go uncompressed
    unblock()
    await h.settle()
    expect(h.sent.length).toBe(0) // the compressed copy is not sent again
  })

  test('a beacon round sends the events batches before the replay chunks (the keepalive quota is shared)', async () => {
    const h = harness({ gzip: () => new Promise<Uint8Array>(() => {}) }) // compressing forever: nothing on the wire
    const chunk = (): Outgoing => ({ ...batch(), lane: 'replay', mode: 'replay', replay: [{ type: 2, data: { pad: 'x'.repeat(2000) }, timestamp: 1 }] }) as unknown as Outgoing
    const r1 = chunk()
    const e1 = batch(1, 2000)
    const r2 = chunk()
    const e2 = batch(1, 2000)
    for (const b of [r1, e1, r2, e2]) h.t.enqueue(b)
    await h.settle()
    h.t.beaconAll()
    expect(h.beacons.map((x) => JSON.parse(x.body).batch)).toEqual([e1.batch, e2.batch, r1.batch, r2.batch])
  })

  test('a big chunk sent as a plain fetch (it dies with the page) also waits in the offline queue until it is through', async () => {
    const { store, stored } = memStore()
    const answers: (() => void)[] = []
    const keepalive: boolean[] = []
    const h = harness({
      store,
      gzip: null, // as sent: the size decides keepalive
      maxBody: 2 * 1024 * 1024,
      send: (_url, body, keep) => {
        keepalive.push(keep)
        return new Promise<Res>((r) => answers.push(() => r({ status: 202 })))
      },
    })
    const snapshot = { ...batch(), lane: 'replay', mode: 'replay', replay: [{ type: 2, data: { pad: 'x'.repeat(70_000) }, timestamp: 1 }] } as unknown as Outgoing
    const small = batch(1, 100)
    h.t.enqueue(snapshot)
    h.t.enqueue(small)
    await h.settle()
    expect(keepalive).toEqual([false, true])
    h.t.beaconAll()
    expect(h.beacons.length).toBe(0) // both are on the wire
    expect(Object.keys(stored)).toEqual([snapshot.batch]) // the plain fetch would die with the page
    for (const a of answers) a()
    await h.settle()
    expect(Object.keys(stored)).toEqual([]) // it got through after all: nothing to send again
  })

  test('a big chunk on the wire does not hold its lane: the chunks behind it (a next snapshot) go by keepalive meanwhile', async () => {
    const { store, stored } = memStore()
    const answers: (() => void)[] = []
    const sent: [string, boolean][] = []
    const h = harness({
      store,
      gzip: null,
      maxBody: 2 * 1024 * 1024,
      send: (_url, body, keep) => {
        sent.push([(JSON.parse(body as string) as Outgoing).batch, keep])
        return new Promise<Res>((r) => answers.push(() => r({ status: 202 })))
      },
    })
    const chunk = (pad: number, type = 3) => ({ ...batch(), lane: 'replay', mode: 'replay', replay: [{ type, data: { pad: 'x'.repeat(pad) }, timestamp: 1 }] }) as unknown as Outgoing
    const big = chunk(70_000, 2)
    const next = chunk(100)
    const after = chunk(100)
    h.t.enqueue(big)
    h.t.enqueue(next)
    h.t.enqueue(after)
    await h.settle()
    expect(sent).toEqual([[big.batch, false], [next.batch, true]]) // the keepalive ones still go one at a time
    answers[1]!()
    await h.settle()
    expect(sent.map((x) => x[0])).toEqual([big.batch, next.batch, after.batch])
    h.t.beaconAll()
    expect(h.beacons.length).toBe(0)
    expect(Object.keys(stored)).toEqual([big.batch]) // still on its way: the next page load sends it again if it dies
    answers[0]!()
    answers[2]!()
    await h.settle()
    expect(Object.keys(stored)).toEqual([])
    expect(h.t.stats().queued).toBe(0)
  })

  test('a big events batch still holds its lane: events keep their order (ingest folds them as they arrive)', async () => {
    const answers: (() => void)[] = []
    const sent: string[] = []
    const h = harness({
      gzip: null,
      maxBody: 2 * 1024 * 1024,
      send: (_url, body) => {
        sent.push((JSON.parse(body as string) as Outgoing).batch)
        return new Promise<Res>((r) => answers.push(() => r({ status: 202 })))
      },
    })
    const big = batch(1, 70_000)
    const next = batch(1, 10)
    h.t.enqueue(big)
    h.t.enqueue(next)
    await h.settle()
    expect(sent).toEqual([big.batch])
    answers[0]!()
    await h.settle()
    expect(sent).toEqual([big.batch, next.batch])
  })

  /** A batch the browser's sendBeacon took (it answered true), and nothing on the wire. */
  async function beaconed(over: Partial<TransportDeps> = {}) {
    const m = memStore()
    const h = harness({ store: m.store, ...over })
    const b = batch(1, 10)
    h.t.hold(true) // not sent by fetch before the page hides
    h.t.enqueue(b)
    h.t.beaconAll()
    h.t.hold(false)
    await h.settle()
    return { ...m, h, b }
  }

  test('a beacon the browser took stays queued and in the offline queue, marked with its time, and is not sent again meanwhile', async () => {
    const { h, b, stored } = await beaconed()
    expect(h.beacons.map((x) => JSON.parse(x.body).batch)).toEqual([b.batch])
    expect(stored[b.batch]!.s).toBe(1_000_000)
    expect(h.t.stats().queued).toBe(1)
    h.t.beaconAll()
    h.t.enqueue(batch())
    await h.advance(CONFIRM_MS - 1)
    expect(h.beacons.length).toBe(1) // not beaconed twice
    expect(h.sent.map((x) => x.b.batch)).not.toContain(b.batch) // and no 2xx confirms it
    expect(stored[b.batch]).toBeDefined()
  })

  test('no freeze: CONFIRM_MS later the beacon is confirmed, gone from memory and the offline queue, never sent again', async () => {
    const { h, b, stored } = await beaconed()
    await h.advance(CONFIRM_MS)
    expect(stored[b.batch]).toBeUndefined()
    expect(h.t.stats().queued).toBe(0)
    await h.advance(60_000)
    expect(h.sent.length).toBe(0)
  })

  test('a freeze after the beacon, then back within 30 s: sent again by fetch with the same batch id, unmarked on disk', async () => {
    const { h, b, stored } = await beaconed({ send: async (url, body) => (h.sent.push({ url, b: JSON.parse(body as string), size: 0, gz: false }), { status: 0 }), gzip: null })
    await h.advance(1000)
    dispatchEvent(new Event('freeze'))
    await h.advance(CONFIRM_MS)
    await h.settle()
    expect(h.sent.map((x) => x.b.batch)).toEqual([b.batch])
    expect(h.sent[0]!.b).toMatchObject({ batch: b.batch, seq: b.seq, session: b.session })
    expect(stored[b.batch]).toEqual({ b: expect.objectContaining({ batch: b.batch }), c: 1_000_000, s: undefined }) // retried, no longer marked
  })

  test('a check that fires late (the page was suspended) sends the beacon again', async () => {
    const { h, b, stored } = await beaconed()
    await h.advance(3 * CONFIRM_MS)
    await h.settle()
    expect(h.sent.map((x) => x.b.batch)).toEqual([b.batch])
    expect(stored[b.batch]).toBeUndefined() // through now
  })

  test('into the back/forward cache: Chrome freezes the page right after, and its beacons still count as delivered', async () => {
    const { h, b, stored } = await beaconed()
    dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }))
    dispatchEvent(new Event('freeze'))
    await h.advance(10 * 60_000) // back much later: the check runs late
    await h.settle()
    expect(h.sent.length).toBe(0)
    expect(stored[b.batch]).toBeUndefined()
  })

  test('the check runs again while a beacon waits: a later round is confirmed on its own time', async () => {
    const { h, b, stored } = await beaconed()
    await h.advance(3000)
    const c = batch()
    h.t.hold(true)
    h.t.enqueue(c)
    h.t.beaconAll()
    h.t.hold(false)
    await h.advance(CONFIRM_MS - 3000)
    expect(stored[b.batch]).toBeUndefined()
    expect(stored[c.batch]!.s).toBe(1_003_000)
    await h.advance(3000)
    expect(stored[c.batch]).toBeUndefined()
    expect(h.sent.length).toBe(0)
  })

  test('the next page load sends what a page left, a beacon it never confirmed included, with the same batch id', async () => {
    const { store, stored } = memStore()
    const b = batch(1, 10)
    store.put(b.batch, { b, c: 1_000_000 - 60_000, s: 1_000_000 - 60_000 })
    const h = harness({ store })
    await h.t.restore()
    await h.settle()
    expect(h.sent.map((x) => x.b.batch)).toEqual([b.batch])
    expect(stored[b.batch]).toBeUndefined()
  })

  test('offline: no beacon (the browser would take it and drop it); the offline queue keeps it and it goes once online', async () => {
    const { store, stored } = memStore()
    const h = harness({ store })
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
    try {
      const b = batch()
      h.t.enqueue(b)
      expect(stored[b.batch]).toBeDefined() // at once: a write at pagehide may never land
      h.t.beaconAll()
      await h.settle()
      expect(h.beacons.length).toBe(0)
      expect(h.sent.length).toBe(0)
      expect(stored[b.batch]).toEqual({ b, c: 1_000_000, s: undefined })
    } finally {
      delete (navigator as unknown as { onLine?: boolean }).onLine
    }
    await h.t.pump() // the core pumps on 'online'
    await h.settle()
    expect(h.sent.length).toBe(1)
    expect(Object.keys(stored)).toEqual([])
  })

  test('a full snapshot over the beacon cap stays queued and in the offline queue at pagehide', async () => {
    const { store, stored } = memStore()
    const h = harness({ store })
    const snap = { ...batch(), lane: 'replay', mode: 'replay', replay: [{ type: 2, data: { pad: 'x'.repeat(70_000) }, timestamp: 1 }] } as unknown as Outgoing
    h.t.hold(true)
    h.t.enqueue(snap)
    h.t.beaconAll()
    expect(h.beacons.length).toBe(0) // over the 60 KB beacon cap
    expect(stored[snap.batch]!.b.batch).toBe(snap.batch)
    expect(h.t.stats().queued).toBe(1)
  })

  test('held transports send nothing until released', async () => {
    const h = harness()
    h.t.hold(true)
    h.t.enqueue(batch())
    await h.settle()
    expect(h.sent.length).toBe(0)
    h.t.hold(false)
    await h.settle()
    expect(h.sent.length).toBe(1)
  })

  test('clear() (consent withdrawn) drops everything and never sends again', async () => {
    const h = harness()
    h.t.hold(true)
    h.t.enqueue(batch())
    h.t.clear()
    h.t.hold(false)
    h.t.enqueue(batch())
    await h.settle()
    expect(h.sent.length).toBe(0)
  })
})
