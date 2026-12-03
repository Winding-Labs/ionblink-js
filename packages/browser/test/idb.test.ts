import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { openQueue, OWNER_MS } from '../src/idb'
import type { Outgoing, StoredItem } from '../src/transport'

/** Just enough IndexedDB for idb.ts: databases of object stores, keys in order, requests that complete in order and
 *  transactions that complete after them. `reads` counts getAll() per store. */
function fakeIndexedDB() {
  const dbs = new Map<string, Map<string, Map<string, unknown>>>()
  const reads: Record<string, number> = {}
  const open = (name: string) => {
    const stores = dbs.get(name) || new Map<string, Map<string, unknown>>()
    dbs.set(name, stores)
    const db = {
      objectStoreNames: { contains: (n: string) => stores.has(n) },
      createObjectStore: (n: string) => stores.set(n, new Map()),
      transaction: () => {
        let pending = 0
        const tx: { oncomplete?: () => void; onerror?: () => void; objectStore: (n: string) => unknown } = {
          objectStore: (n: string) => {
            const rows = stores.get(n)!
            const sorted = (): string[] => [...rows.keys()].sort()
            return {
              put: (v: unknown, k: string) => req(() => void rows.set(k, structuredClone(v))),
              delete: (k: string) => req(() => void rows.delete(k)),
              clear: () => req(() => rows.clear()),
              get: (k: string) => req(() => structuredClone(rows.get(k))),
              getAll: () => req(() => ((reads[n] = (reads[n] || 0) + 1), sorted().map((k) => structuredClone(rows.get(k))))),
              getAllKeys: () => req(() => sorted()),
            }
          },
        }
        const queue: (() => void)[] = []
        const req = <T>(fn: () => T) => {
          const r: { result?: T; onsuccess?: () => void } = {}
          pending++
          queue.push(() => {
            r.result = fn()
            r.onsuccess && r.onsuccess()
            pending--
          })
          return r
        }
        const step = (): void => {
          if (queue.length) {
            queue.shift()!()
            setTimeout(step, 0)
          } else if (!pending && tx.oncomplete) tx.oncomplete()
        }
        setTimeout(step, 0)
        return tx
      },
    }
    const r: { result?: unknown; onupgradeneeded?: () => void; onsuccess?: () => void } = { result: db }
    setTimeout(() => {
      r.onupgradeneeded && r.onupgradeneeded()
      r.onsuccess && r.onsuccess()
    }, 0)
    return r
  }
  return { dbs, reads, open }
}

const fake = fakeIndexedDB()
beforeAll(() => Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: fake }))
afterAll(() => delete (globalThis as { indexedDB?: unknown }).indexedDB)

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))
let n = 0
const id = (): string => 'b' + String(++n).padStart(4, '0') // key order is time order, as UUIDv7s are
const events = (): Outgoing => ({ v: 1, batch: id(), sent_at: 0, sdk: { name: 'ionblink-web', v: 't' }, anon: 'a', session: 's', window: 'w', seq: n, lane: 'events', mode: 'full', events: [] }) as unknown as Outgoing
const chunk = (type: number): Outgoing => ({ ...events(), lane: 'replay', mode: 'replay', replay: [{ type: 4, data: {}, timestamp: 1 }, { type, data: {}, timestamp: 1 }] }) as unknown as Outgoing
const rows = (db: string, store: string) => fake.dbs.get(db)!.get(store)!

describe('offline queue (IndexedDB)', () => {
  test('past its cap, a beaconed batch goes before one never sent, and the full snapshot goes last, read from the metadata only', async () => {
    const q = openQueue('ib-cap', 4)!
    const snap = chunk(2) // the oldest: a recording's full snapshot, then what depends on it
    const put = (b: Outgoing, s?: number): void => q.put(b.batch, { b, c: 1, s })
    put(snap)
    await wait()
    const sent = events()
    put(sent, 5) // a beacon took it
    await wait()
    const later = [chunk(3), events(), chunk(3)]
    for (const b of later) {
      put(b)
      await wait()
    }
    const qs = rows('ib-cap', 'q')
    expect(qs.size).toBe(4)
    expect(qs.has(sent.batch)).toBe(false) // the beaconed one went first, though newer than the snapshot
    expect(rows('ib-cap', 'm').has(sent.batch)).toBe(false)
    expect(qs.has(snap.batch)).toBe(true)
    put(events())
    await wait()
    expect(qs.size).toBe(4)
    expect(qs.has(snap.batch)).toBe(true) // then the oldest of the rest, never the snapshot
    expect(qs.has(later[0]!.batch)).toBe(false)
    expect(fake.reads.q || 0).toBe(0) // eviction never read the batches themselves
  })

  test("another live page's records are left alone; once it's gone (left, or no heartbeat) the next page takes them", async () => {
    const a = openQueue('ib-tabs')!
    const b = openQueue('ib-tabs')!
    const r = events()
    a.put(r.batch, { b: r, c: 1 })
    a.beat()
    await wait()
    expect(await b.all()).toEqual([]) // a is alive
    expect(await a.take(r.batch)).toBe(true)
    a.gone() // a left
    await wait()
    expect((await b.all()).map((x) => x.b.batch)).toEqual([r.batch])
    expect(await a.take(r.batch)).toBe(false) // b's now: a doesn't send it too
    const c = openQueue('ib-tabs')!
    expect(await c.all()).toEqual([]) // b took it and beats
    const m = rows('ib-tabs', 'm')
    for (const [k] of m) if (k.startsWith('~')) m.set(k, Date.now() - OWNER_MS - 1) // b stopped beating
    expect((await c.all()).map((x) => x.b.batch)).toEqual([r.batch])
  })

  test('a beacon sent again by fetch is no longer marked beaconed (eviction keeps it as never sent)', async () => {
    const q = openQueue('ib-take')!
    const r = events()
    q.put(r.batch, { b: r, c: 1, s: 5 })
    await wait()
    expect((rows('ib-take', 'm').get(r.batch) as { s?: number }).s).toBe(5)
    expect(await q.take(r.batch)).toBe(true)
    expect((rows('ib-take', 'm').get(r.batch) as { s?: number }).s).toBeUndefined()
  })
})
