// CDN build of the replay chunk: registers itself with the core that loaded it. It loads the inspector chunk (console
// and network) itself, from its own directory with Subresource Integrity and the core's nonce, as the core loads the
// other chunks, so the core carries neither the inspector's name nor its hash.
import { start } from './replay'
import type { InspectStart, ReplayApi } from './types'

declare const __IB_CHUNK_I__: string
declare const __IB_CHUNK_I_SRI__: string

type Register = (name: string, fn: unknown) => void
const w = window as unknown as { __ionblink_chunk?: Register }
const me = document.currentScript as HTMLScriptElement | null
const base = me && me.src ? me.src.slice(0, me.src.lastIndexOf('/') + 1) : 'https://cdn.ionblink.com/sdk/'
let inspector: Promise<InspectStart> | null = null

function loadInspect(): Promise<InspectStart> {
  if (inspector) return inspector
  inspector = new Promise<InspectStart>((res, rej) => {
    const prev = w.__ionblink_chunk
    // the inspector registers like every chunk; the core's own registrations pass through
    w.__ionblink_chunk = (n, fn) => {
      if (n !== 'i') return prev && prev(n, fn)
      w.__ionblink_chunk = prev
      res(fn as InspectStart)
    }
    const s = document.createElement('script')
    s.async = true
    s.src = base + __IB_CHUNK_I__
    s.integrity = __IB_CHUNK_I_SRI__
    s.crossOrigin = 'anonymous'
    if (me && me.nonce) s.nonce = me.nonce
    s.onerror = () => {
      w.__ionblink_chunk = prev
      inspector = null
      rej(new Error('chunk failed to load (network, CSP or integrity): ' + s.src))
    }
    ;(document.head || document.documentElement).appendChild(s)
  })
  return inspector
}

if (w.__ionblink_chunk) w.__ionblink_chunk('r', (api: ReplayApi) => start(api, loadInspect))
