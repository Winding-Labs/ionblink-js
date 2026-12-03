// The offline queue: one IndexedDB database per site key, one object store of batches keyed by batch id (UUIDv7,
// so key order is time order). Bounded to `max` records. Past it, what goes first: a batch a beacon took (it most
// likely arrived) before one never sent, and a replay chunk with a full snapshot last (every chunk after it replays
// nothing without it, and it's the oldest of its recording); the oldest first within each. Memory only when IndexedDB
// is missing.

import type { QueueStore, StoredItem } from './transport'
import { report } from './util'

export function openQueue(name: string, max = 50): QueueStore | null {
  if (typeof indexedDB === 'undefined') return null
  // open() can throw synchronously (Firefox private windows, blocked storage): memory only, reported once
  const db = new Promise<IDBDatabase | null>((res) => {
    try {
      const r = indexedDB.open(name, 1)
      r.onupgradeneeded = () => r.result.createObjectStore('q')
      r.onsuccess = () => res(r.result)
      r.onerror = () => {
        report('idb.open', r.error)
        res(null)
      }
    } catch (e) {
      report('idb.open', e)
      res(null)
    }
  })

  function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
    return db.then(
      (d) =>
        new Promise<T | undefined>((res) => {
          if (!d) return res(undefined)
          try {
            const tx = d.transaction('q', mode)
            const r = fn(tx.objectStore('q'))
            tx.oncomplete = () => res(r ? r.result : undefined)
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

  return {
    put(id: string, rec: StoredItem) {
      void run('readwrite', (s) => s.put(rec, id)).then(() =>
        run('readwrite', (s) => {
          const k = s.getAllKeys()
          k.onsuccess = () => {
            const keys = k.result
            if (keys.length <= max) return
            const v = s.getAll() as IDBRequest<StoredItem[]> // same order as the keys
            v.onsuccess = () => {
              const rank = v.result.map((r) => (r.s ? 0 : 1) + (r.b.lane === 'replay' && r.b.replay.some((e) => e.type === 2) ? 2 : 0))
              for (const i of keys.map((_, i) => i).sort((a, b) => rank[a]! - rank[b]! || a - b).slice(0, keys.length - max)) s.delete(keys[i]!)
            }
          }
        }),
      )
    },
    del(id: string) {
      void run('readwrite', (s) => s.delete(id))
    },
    all() {
      return run<StoredItem[]>('readonly', (s) => s.getAll() as IDBRequest<StoredItem[]>).then((r) => r || [])
    },
    clear() {
      void run('readwrite', (s) => s.clear())
    },
  }
}
