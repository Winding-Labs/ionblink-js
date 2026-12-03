// The offline queue: one IndexedDB database per site key. Two object stores: `q` the batches, keyed by batch id
// (UUIDv7, so key order is time order); `m` each batch's small metadata (beaconed at, full snapshot, owning page)
// under the same key, and each page's heartbeat under `~` + its id. A page owns what it writes and beats while it holds records; another page (a second tab,
// the next page load) takes only records whose owner is gone (left, or no heartbeat for OWNER_MS). Bounded to `max`
// batches. Past it, what goes first: a batch a beacon took (it most likely arrived) before one never sent, and a replay
// chunk with a full snapshot last (every chunk after it replays nothing without it, and it's the oldest of its
// recording); the oldest first within each, read from the metadata, never the batches. Memory only when IndexedDB is
// missing.

import type { QueueStore, StoredItem } from './transport'
import { report } from './util'

interface Meta {
  /** beaconed at, ms (not yet confirmed) */
  s?: number
  /** holds a full snapshot */
  f?: boolean
  /** the owning page */
  o: string
}

/** A page that hasn't beaten for this long is gone (it beats every 4 s while it holds records: transport.ts). */
export const OWNER_MS = 10000

export function openQueue(name: string, max = 50): QueueStore | null {
  if (typeof indexedDB === 'undefined') return null
  const me = Math.random().toString(36).slice(2)
  // open() can throw synchronously (Firefox private windows, blocked storage): memory only, reported once. It can also
  // wait forever (blocked by a tab of an older version holding version 1 open, or storage that never answers): memory
  // only after 3 s, so a send that asks the queue first (take) never waits on it
  const db = new Promise<IDBDatabase | null>((res) => {
    setTimeout(() => res(null), 3000)
    try {
      const r = indexedDB.open(name, 2)
      r.onupgradeneeded = () => {
        for (const n of 'qm') if (!r.result.objectStoreNames.contains(n)) r.result.createObjectStore(n)
      }
      r.onsuccess = () => {
        r.result.onversionchange = () => r.result.close() // a newer version's tab must not wait on this one
        res(r.result)
      }
      r.onerror = () => {
        report('idb.open', r.error)
        res(null)
      }
    } catch (e) {
      report('idb.open', e)
      res(null)
    }
  })

  /** One transaction over both stores; resolves with what `fn`'s returned getter gives once it completes. */
  function run<T>(mode: IDBTransactionMode, fn: (s: (n: string) => IDBObjectStore) => (() => T) | void): Promise<T | undefined> {
    return db.then(
      (d) =>
        new Promise<T | undefined>((res) => {
          if (!d) return res(undefined)
          try {
            const tx = d.transaction(['q', 'm'], mode)
            const r = fn((n) => tx.objectStore(n))
            tx.oncomplete = () => res(r ? r() : undefined)
            tx.onerror = () => {
              report('idb.tx', tx.error)
              res(undefined)
            }
          } catch (e) {
            report('idb.tx', e)
            res(undefined)
          }
        }),
    )
  }

  /** Every key and value of a store, in key order, handed to `fn` (requests complete in the order they were made). */
  const each = <V>(s: IDBObjectStore, fn: (all: Map<IDBValidKey, V>) => void): void => {
    const k = s.getAllKeys()
    const v = s.getAll()
    v.onsuccess = () => fn(new Map(k.result.map((key, i) => [key, v.result[i] as V])))
  }

  return {
    put(id: string, rec: StoredItem) {
      const { b, c, s } = rec
      void run('readwrite', (st) => {
        const m = st('m')
        st('q').put({ b, c }, id)
        m.put({ s, f: b.lane === 'replay' && b.replay.some((e) => e.type === 2), o: me } as Meta, id)
        const k = st('q').getAllKeys()
        k.onsuccess = () => {
          const keys = k.result
          if (keys.length > max)
            each<Meta>(m, (meta) => {
              const rank = (i: number): number => {
                const x = meta.get(keys[i]!)
                return x ? (x.s ? 0 : 1) + (x.f ? 2 : 0) : 1
              }
              for (const i of keys.map((_, i) => i).sort((a, b) => rank(a) - rank(b) || a - b).slice(0, keys.length - max)) {
                st('q').delete(keys[i]!)
                m.delete(keys[i]!)
              }
            })
        }
      })
    },
    del(id: string) {
      void run('readwrite', (st) => {
        st('q').delete(id)
        st('m').delete(id)
      })
    },
    all() {
      // the records whose page is gone, made this page's in the same transaction: two pages restoring at once never
      // both take one
      const out: StoredItem[] = []
      return run('readwrite', (st) => {
        const t = Date.now()
        const m = st('m')
        each<Meta | number>(m, (meta) => {
          const k = st('q').getAllKeys()
          k.onsuccess = () => {
            for (const id of k.result) {
              const x = meta.get(id) as Meta | undefined
              if (x && x.o !== me && (meta.get('~' + x.o) as number) > t - OWNER_MS) continue
              const g = st('q').get(id)
              g.onsuccess = () => g.result && out.push(g.result)
              m.put({ ...x, o: me, s: undefined }, id) // this page sends it by fetch
            }
            for (const [o, u] of meta) if ((u as number) < t - OWNER_MS) m.delete(o) // the heartbeats of pages gone
            m.put(t, '~' + me)
          }
        })
        return () => out
      }).then((r) => r || [])
    },
    clear() {
      void run('readwrite', (st) => {
        for (const n of 'qm') st(n).clear()
      })
    },
    beat() {
      void run('readwrite', (st) => void st('m').put(Date.now(), '~' + me))
    },
    gone() {
      void run('readwrite', (st) => void st('m').delete('~' + me))
    },
    take(id: string) {
      // still this page's? Then it goes by fetch, no longer marked beaconed (eviction keeps it as never sent)
      let ok = false
      return run('readwrite', (st) => {
        const g = st('m').get(id)
        g.onsuccess = () => {
          const x = g.result as Meta | undefined
          if ((ok = !!x && x.o === me)) st('m').put({ ...x, s: undefined }, id)
        }
        return () => ok
      }).then((r) => r !== false) // no database: memory only, nobody else to take it
    },
  }
}
