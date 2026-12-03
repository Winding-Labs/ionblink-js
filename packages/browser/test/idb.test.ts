import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { openQueue } from '../src/idb'
import type { Outgoing, StoredItem } from '../src/transport'

/** Just enough IndexedDB for idb.ts: one object store, keys in order, requests and transactions that complete later. */
function fakeIndexedDB() {
  const rows = new Map<string, unknown>()
  const sorted = (): string[] => [...rows.keys()].sort()
  const db = {
    createObjectStore: () => ({}),
    transaction: () => {
      let pending = 0
      const tx: { oncomplete?: () => void; onerror?: () => void; objectStore: () => unknown } = {
        objectStore: () => store,
      }
      const req = <T>(fn: () => T) => {
        const r: { result?: T; onsuccess?: () => void } = {}
        pending++
        queueMicrotask(() => {
          r.result = fn()
          r.onsuccess && r.onsuccess()
          pending--
        })
        return r
      }
      const store = {
        put: (v: unknown, k: string) => req(() => void rows.set(k, structuredClone(v))),
        delete: (k: string) => req(() => void rows.delete(k)),
        clear: () => req(() => rows.clear()),
        getAll: () => req(() => sorted().map((k) => structuredClone(rows.get(k)))),
        getAllKeys: () => req(() => sorted()),
      }
      const done = (): unknown => (pending ? setTimeout(done, 0) : tx.oncomplete && tx.oncomplete())
      setTimeout(done, 0)
      return tx
    },
  }
  return {
    rows,
    open: () => {
      const r: { result?: unknown; onupgradeneeded?: () => void; onsuccess?: () => void } = { result: db }
      setTimeout(() => {
        r.onupgradeneeded && r.onupgradeneeded()
        r.onsuccess && r.onsuccess()
      }, 0)
      return r
    },
  }
}

const fake = fakeIndexedDB()
beforeAll(() => Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: fake }))
afterAll(() => delete (globalThis as { indexedDB?: unknown }).indexedDB)

const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms))
let n = 0
const id = (): string => 'b' + String(++n).padStart(4, '0') // key order is time order, as UUIDv7s are
const events = (): Outgoing => ({ v: 1, batch: id(), sent_at: 0, sdk: { name: 'ionblink-web', v: 't' }, anon: 'a', session: 's', window: 'w', seq: n, lane: 'events', mode: 'full', events: [] }) as unknown as Outgoing
const chunk = (type: number): Outgoing => ({ ...events(), lane: 'replay', mode: 'replay', replay: [{ type: 4, data: {}, timestamp: 1 }, { type, data: {}, timestamp: 1 }] }) as unknown as Outgoing

describe('offline queue (IndexedDB)', () => {
  test('past its cap the oldest go first, a full snapshot last', async () => {
    const q = openQueue('ib-test', 4)!
    const snap = chunk(2) // the oldest: a recording's full snapshot, then what depends on it
    const put = (b: Outgoing): void => q.put(b.batch, { b, c: 1 } as StoredItem)
    put(snap)
    await wait()
    const later = [events(), chunk(3), events(), chunk(3)]
    for (const b of later) {
      put(b)
      await wait()
    }
    expect(fake.rows.size).toBe(4)
    expect(fake.rows.has(snap.batch)).toBe(true) // older than all of them, but every later chunk needs it
    expect(fake.rows.has(later[0]!.batch)).toBe(false)
    put(events())
    await wait()
    expect(fake.rows.size).toBe(4)
    expect(fake.rows.has(snap.batch)).toBe(true)
    expect(fake.rows.has(later[1]!.batch)).toBe(false)
    expect((await q.all()).map((r) => r.b.batch)[0]).toBe(snap.batch)
  })

  test('an aborted transaction settles: nothing waits on it forever', async () => {
    const real = (globalThis as { indexedDB?: unknown }).indexedDB
    const db = {
      transaction: () => {
        const tx: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; objectStore: () => unknown } = {
          objectStore: () => ({ getAll: () => ({}) }),
        }
        setTimeout(() => tx.onabort && tx.onabort(), 0)
        return tx
      },
    }
    const open = () => {
      const r: { result?: unknown; onsuccess?: () => void } = { result: db }
      setTimeout(() => r.onsuccess && r.onsuccess(), 0)
      return r
    }
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: { open } })
    try {
      expect(await openQueue('ib-abort')!.all()).toEqual([])
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: real })
    }
  })
})
