// The replay controller: the gate (mode, kill switch, remote config, sampling, blocked paths, the page budget), loading
// the replay chunk after the load event (or LOAD_WAIT_MS into the page), starting and stopping the recorder. It
// ships in the extras chunk, not the core: replay doesn't start while the page loads, and the extras chunk loads at
// boot, so the core stays small and replay starts no later. The core keeps the replay state (it goes into every batch's context) and calls in here
// through XHandle.replay. Until the extras chunk arrives replay is off, so stopping needs nothing from here.

import type { RemoteConfig, ReplayOffReason } from './protocol'
import type { ReplayHandle, ReplayHost, ReplayStart, XApi } from './types'
import { fnv1a, guard, now, report } from './util'

const arr = (v: unknown): string[] => (Array.isArray(v) ? v : [])

const glob = (g: string): RegExp => new RegExp('^' + g.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')

/** How far into the page (since navigation) replay waits for the load event at most. A page whose load event comes
 *  late (a hero video, a slow image, a request that hangs) recorded nobody who left before it: about half of the visits
 *  with no recording (2026-12-02). */
const LOAD_WAIT_MS = 3000

/** After the page's load event, or LOAD_WAIT_MS into the page at most: replay doesn't compete with a page loading at a
 *  normal pace, and a slow one still records. Then at once, not at idle: requestIdleCallback held the chunk back up to 3 s
 *  more on a busy page, and short visits on slow phones got no recording (ePlan, 2026-12-03). */
const afterLoad = (fn: () => void): void => {
  if (document.readyState === 'complete') return fn()
  let n = 0
  const once = (): unknown => n++ || fn()
  addEventListener('load', once)
  setTimeout(once, LOAD_WAIT_MS - performance.now()) // past it already: at once
}

export function createReplay(api: XApi): ReplayHost {
  let loading = false // a stop while the chunk loads must not allow a second load
  // not again on this page: the recorder hit the page budget, threw, declined (crawler, DOM too large) or its chunk
  // didn't load. Each tab switch would otherwise try again (and report or add a script tag again)
  let dead: ReplayOffReason | '' = ''
  // config is in and the mode isn't replay: waiting for the visitor's consent (or they chose less). A recording that
  // starts after that reads no requests from before it.
  const waits = (): boolean => {
    const s = api.rs()
    return !!s.cfg && s.mode !== 'replay'
  }
  let waited = waits()

  const blocked = (path: string): boolean => {
    const g = api.rs().opts.blockPaths
    return !!g && g.some((x) => typeof x === 'string' && glob(x).test(path))
  }

  function gate(): ReplayOffReason | 'wait' | null {
    const s = api.rs()
    if (waits()) waited = true
    if (s.mode !== 'replay' || !s.sid) return 'mode'
    if (s.killed === 'replay' || s.killed === 'all') return 'killed'
    if (!s.cfg) return s.failed ? 'no_config' : 'wait'
    if (s.cfg.replay.on === false || s.remoteOff) return 'remote_off'
    const local = typeof s.opts.sample === 'number' ? s.opts.sample : 1
    // consent.ts sampledIn, inlined: importing it here would split a shared chunk into the page's first load
    if (fnv1a(s.sid) % 10000 >= Math.min(s.cfg.replay.sample, local) * 10000) return 'sampled_out'
    if (blocked(s.path)) return 'blocked_path'
    if (dead) return dead
    return null
  }

  const off = (r: ReplayOffReason): void => api.rset({ on: false, off: r })

  let lvl = '' // the masking level the recording started at
  // a tab nobody has seen yet (prerendered, or opened in the background and hidden since) would record the app's empty
  // shell and nothing after it (IonRift, 2026-12-02): replay waits for the first time it's shown; events don't
  let seen = false
  for (const t of ['visibilitychange', 'prerenderingchange']) document.addEventListener(t, guard('replay', maybe))
  function maybe(): void {
    // the fresh config raised (or lowered) the level a cached one started the recording at: start again at the new one
    if (api.rget().on && lvl && lvl !== api.level()) stop()
    if (api.rget().on || loading) return
    if (!(seen = seen || (document.visibilityState === 'visible' && !(document as { prerendering?: boolean }).prerendering))) return
    const g = gate()
    if (g === 'wait') return
    if (g) return off(g)
    loading = true
    afterLoad(
      guard('replay.go', () => {
        Promise.resolve().then(() => api.loadReplay()).then(
          guard('replay.start', (start: ReplayStart) => {
            loading = false
            const g2 = gate()
            if (g2) {
              if (g2 !== 'wait') off(g2)
              return
            }
            const s = api.rs()
            const rc: RemoteConfig['replay'] | undefined = s.cfg ? s.cfg.replay : undefined
            api.rset({ on: true })
            lvl = api.level()
            let handle: ReplayHandle | string
            try {
              handle = start({
                level: api.level(),
                mask: arr(s.opts.maskSelectors).concat(arr(rc && rc.mask_selectors)),
                block: arr(s.opts.blockSelectors).concat(arr(rc && rc.block_selectors)),
                send: api.send,
                every: api.every,
                stop: (r) => {
                  if (r === 'budget') dead = r
                  stop(r)
                },
                report,
                cfg: () => {
                  const c = api.rs().cfg
                  return c ? c.replay : undefined
                },
                opts: s.opts,
                fresh: !waited,
              })
            } catch (e) {
              off((dead = 'unsupported'))
              report('replay.record', e)
              return
            }
            if (typeof handle === 'string') return off((dead = handle as ReplayOffReason)) // the chunk declined: crawler, DOM too large
            if (!api.rget().on) {
              handle.stop() // stopped while starting
              return
            }
            api.rset({ on: true, handle })
            api.capture('$replay', { state: 'started' }, now(), false)
          }),
          (e: unknown) => {
            loading = false
            off((dead = 'load_failed'))
            report('replay.load', e)
          },
        )
      }),
    )
  }

  function stop(reason?: ReplayOffReason): void {
    const cur = api.rget()
    api.rset(reason ? { on: false, off: reason } : { on: false })
    if (cur.handle) {
      try {
        cur.handle.stop()
      } catch (e) {
        report('replay.stop', e)
      }
    }
    if (cur.on) api.capture('$replay', { state: 'stopped', reason: reason || 'paused' }, now(), false)
  }

  return {
    maybe,
    stop,
    restart() {
      if (!api.rget().on) return
      stop()
      maybe()
    },
    nav(path) {
      const cur = api.rget()
      if (cur.on && blocked(path)) stop('blocked_path')
      else if (!cur.on && cur.off === 'blocked_path') maybe()
    },
  }
}
