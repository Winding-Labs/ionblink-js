// The lazy replay chunk: rrweb's recorder (record-only) with the masking options for the current level (mask.ts),
// and the chunking of its output. Loaded only when the mode is `replay` and remote config samples the session in.
// The core decides whether to record and wraps each chunk in a ReplayChunk envelope (ids, seq) for the replay lane.
// When the site turned console or network capture on (remote config) and the page didn't refuse it (init options),
// it loads the inspector chunk (inspect.ts), whose plugin events join the same chunks, and stops it with the recorder.

import { record } from '@rrweb/record'
import { LIMITS, type ReplayOffReason, type RrwebEvent } from './protocol'
import type { InspectHandle, InspectStart, ReplayApi, ReplayHandle } from './types'
import { EXTENSION_UI, extensionUi, inliner, maskAttrsFn, publicPaths, replayOptions, validSelectors } from './mask'
import { maskUrl, scrub, seg } from './scrub'

/** Raw size estimate per chunk (a full snapshot always goes in one of its own, counted at its real length). Gzip usually lands under the 60 KB batch cap, and the
 *  core splits a bigger chunk before sending; a full snapshot is one event and can't be split, so a heavy page's goes
 *  as it is, and ingest writes it to R2 itself when it is over 120 KB (up to 2 MB as sent). */
const CHUNK = 200 * 1024
/** Per page load, across restarts (rotation, masking changes): past this, recording stops ('budget'). */
const PAGE_MAX = 20 * 1024 * 1024
let total = 0
const CRAWLER = /bot\b|crawl|spider|slurp|facebookexternalhit|embedly|lighthouse|pagespeed/i
/** rrweb's incremental sources for what the visitor does: a click or tap (2) and typing (5). The chunk holding one goes
 *  within SOON ms, as PostHog's recorder sends every 2 s, instead of the lane's 10 s: a tab that ends without a hide
 *  or pagehide (an app killed, a browser closed by a script or a crash) still has its last click. */
const ACTS = [2, 5]
const SOON = 2000
/** ≈ 50 ms for the full snapshot on a mid-range device. */
const MAX_ELEMENTS = 15000
/** Attribute changes per element: BURST at once, then RATE a second (PostHog's limits). A JS animation rewrites a style
 *  every frame (React Native Web: 115 a second an element): IonMaker spent the 20 MB page budget in 136 s and recorded
 *  nothing after it (2026-12-03). What's held back goes out as one change an element within HOLD_MS, so the replay
 *  still ends on the element's last state. */
const BURST = 100
const RATE = 10
const HOLD_MS = 1000
/** A fresh full snapshot GROWN_MS after the first burst that adds more nodes than the page's snapshot had (only in the
 *  page load's first recording, within GROWN_WITHIN ms of its start), and every CHECKOUT_MS while the tab is visible
 *  and the visitor clicked, typed or scrolled since the last one (PostHog: 5 min), until half the page budget is used
 *  (snapshots counted at their real length). A replay needs every chunk since its last full snapshot: IonRift's first
 *  snapshot was its 32-node HTML shell, the chunk with React's first render never arrived, and all 165 s of the page
 *  load played blank (2026-12-03). A ticking clock or a carousel alone doesn't count: an idle dashboard left open would
 *  send a snapshot every 5 minutes. */
const GROWN_MS = 1000
const GROWN_WITHIN = 30000
const CHECKOUT_MS = 5 * 60 * 1000
/** rrweb's incremental sources that are the visitor: a click or tap (2), a scroll (3), typing (5). */
const INPUT = [2, 3, 5]
/** The stream's last visibility marker, across restarts on this page (replay stops 60 s into a hide, starts on return). */
let hid = false
/** No recording has started on this page yet (the first-burst snapshot is for the page load's first one). */
let first = true

/** rrweb's serialized node (rrweb-snapshot): type 2 is an element. `isShadowHost`: it has an open shadow root;
 *  `isShadow`: it is a child of one. */
export interface SNode {
  type: number
  id: number
  attributes?: Record<string, unknown>
  childNodes?: SNode[]
  isShadowHost?: boolean
  isShadow?: boolean
}

/** The data of a mutation (incremental source 0) or another incremental event: `id`, the node it is about; `styleId`,
 *  the style sheet (8, 13); `styles`, the sheets an adoption (15) is the first to send. */
export interface Change {
  source?: number
  id?: number
  styleId?: number
  styles?: { styleId: number }[]
  adds?: { parentId: number; nextId?: number | null; node: SNode }[]
  removes?: { parentId: number; id: number }[]
  texts?: { id: number }[]
  attributes?: { id: number; attributes: Record<string, unknown> }[]
}

/** Keeps browser extensions' UI out of the stream, and what rrweb records inside a blocked shadow host.
 *  - A host EXTENSION_UI names is blocked by rrweb (an empty box). One extensionUi finds keeps its element and light
 *    DOM; its shadow root is left out.
 *  - rrweb leaves a blocked host's shadow root out of a snapshot, but still records nodes added straight into it later
 *    (Readwise adds its 315 KB stylesheet after its host). Such an add is dropped while the host is still blocked
 *    (`block`: the recorder's blockSelector), or is extension UI by then (its sheet came after its host).
 *  - An extension's adopted style sheets (constructable, sent again with each full snapshot) are dropped too.
 *  `cut` holds the ids of the nodes left out: the player never gets them, so later changes, clicks or scrolls on them
 *  carry nothing it could show. Nothing of the site goes in it, so an element the site blocks for a while (a lazy
 *  image's `data:` placeholder) records as before once it isn't. `el`: the live element for an id. */
export function createCut(
  el: (id: number) => Element | null,
  block: string,
): {
  /** Takes an extension's shadow root out of a serialized element (a snapshot's or an added tree's). */
  node: (n: SNode) => void
  /** Whether an added node is left out (with everything under it): under a node left out, or straight into the shadow
   *  root of a host that is blocked or extension UI. One that goes before a node left out goes last instead (the
   *  player can't place it before a node it never got). */
  under: (a: { parentId: number; nextId?: number | null; node: SNode }) => boolean
  /** Takes out of a change what touches a node left out; false when nothing is left. `snap`: a full snapshot started
   *  (rrweb numbers style sheets from 1 again). */
  keep: (d: Change) => boolean
  snap: () => void
} {
  const cut = new Set<number>()
  /** Style sheets an extension's adoption was the first to send. */
  const sheets = new Set<number>()
  const out = (ns: SNode[]): void => {
    const st = ns.slice()
    while (st.length) {
      const k = st.pop()!
      cut.add(k.id)
      if (k.childNodes) for (const c of k.childNodes) st.push(c)
    }
  }
  const ext = (h: Element | null): boolean => !!h && (h.matches(EXTENSION_UI) || extensionUi(h))
  return {
    node(n) {
      if (cut.size) cut.delete(n.id) // recorded again outside (a new snapshot, a move)
      if (n.isShadowHost && n.childNodes && ext(el(n.id))) {
        out(n.childNodes.filter((c) => c.isShadow))
        n.childNodes = n.childNodes.filter((c) => !c.isShadow)
      }
    },
    under(a) {
      let h: Element | null
      const left = cut.has(a.parentId) || (!!a.node.isShadow && !!(h = el(a.parentId)) && (h.matches(block) || extensionUi(h)))
      if (left) out([a.node])
      else if (a.nextId != null && cut.has(a.nextId)) a.nextId = null
      return left
    },
    keep(d) {
      if (d.source === 15) {
        if (d.id === undefined || !ext(el(d.id))) return true // a sheet the page's own elements may share
        for (const s of d.styles || []) sheets.add(s.styleId)
        return false
      }
      if (d.styleId !== undefined && sheets.has(d.styleId)) return false
      if (!cut.size) return true
      if (d.source !== 0) return d.id === undefined || !cut.has(d.id)
      if (d.texts) d.texts = d.texts.filter((t) => !cut.has(t.id))
      if (d.attributes) d.attributes = d.attributes.filter((m) => !cut.has(m.id))
      if (d.removes) d.removes = d.removes.filter((m) => !cut.has(m.parentId) && !cut.has(m.id))
      return !!((d.adds && d.adds.length) || (d.texts && d.texts.length) || (d.attributes && d.attributes.length) || (d.removes && d.removes.length))
    },
    snap() {
      sheets.clear()
    },
  }
}

/** `loadInspect`: the inspector chunk, from the build's entry (replay-cdn.ts: a script with integrity; replay-npm.ts:
 *  a dynamic import), so neither the core nor this file carries a way to load it. */
export function start(api: ReplayApi, loadInspect?: () => Promise<InspectStart>): ReplayHandle | ReplayOffReason {
  if (CRAWLER.test(navigator.userAgent)) return 'crawler'
  if (document.getElementsByTagName('*').length > MAX_ELEMENTS) return 'dom_too_large'
  const extraMask = validSelectors(api.mask)
  // an image inlined once it loads (mask.ts inliner) goes as its own src change, already masked, after whatever the
  // limit holds for it (a held src would otherwise come later and replace the image)
  const inl = inliner(
    api.opts && api.opts.inlineImages,
    api.level,
    extraMask,
    validSelectors(api.block),
    (img, src) => {
      const id = record.mirror.getId(img)
      try {
        if (id > 0) {
          limit.one(id)
          inl!.n = src.length
          emit({ type: 3, timestamp: Date.now(), data: { source: 0, adds: [], removes: [], texts: [], attributes: [{ id, attributes: { src, srcset: null } }] } } as RrwebEvent, true)
        }
      } catch (e) {
        api.report('replay.inline', e)
      }
    },
    () => live,
  )
  const fix = maskAttrsFn(api.level, extraMask, publicPaths(api.opts && api.opts.publicImages, location.origin), inl)
  const el = (id: number): Element | null => {
    const n = record.mirror.getNode(id) as Node | null
    return n && n.nodeType === 1 ? (n as Element) : null
  }
  const opts = replayOptions(api.level, extraMask, validSelectors(api.block))
  const cut = createCut(el, opts.blockSelector)
  /** Masks the attributes of a serialized tree (iterative: DOM depth is unbounded), leaves extensions' shadow roots out
   *  (createCut), and counts its nodes. */
  function walk(root: SNode | undefined): number {
    const st = root ? [root] : []
    let c = 0
    while (st.length) {
      const n = st.pop()!
      c++
      cut.node(n)
      if (n.type === 2 && n.attributes) fix(n.attributes, el(n.id), false)
      if (n.childNodes) for (const k of n.childNodes) st.push(k)
    }
    return c
  }
  /** Attribute values and the page URL leave the browser only through here (rrweb has no hook for either). False when
   *  nothing of the event is left (all of it was extension UI or inside a blocked shadow root). */
  function maskEvent(ev: RrwebEvent): boolean {
    const d = ev.data as (Change & { href?: string; node?: SNode }) | null
    if (!d) return true
    let n = 0
    if (ev.type === 4 && d.href) d.href = maskUrl(d.href).url // meta: the page URL, query values masked
    else if (ev.type === 2) {
      cut.snap()
      n = walk(d.node)
    } else if (ev.type === 3) {
      // in order: rrweb adds a parent before its children
      if (d.source === 0 && d.adds)
        d.adds = d.adds.filter((a) => {
          if (cut.under(a)) return false
          n += walk(a.node)
          return true
        })
      if (!cut.keep(d)) return false
      if (d.source === 0 && d.attributes) for (const m of d.attributes) fix(m.attributes, el(m.id), true)
    }
    check.seen(ev.type, n, d.source)
    return true
  }
  const limit = createLimit((attributes) => {
    try {
      emit({ type: 3, timestamp: Date.now(), data: { source: 0, adds: [], removes: [], texts: [], attributes } } as RrwebEvent, true)
    } catch (e) {
      api.report('replay.limit', e)
    }
  })
  let buf: RrwebEvent[] = []
  let bytes = 0
  let timer: ReturnType<typeof setTimeout> | 0 = 0
  let due = 0
  let live = true

  function flush(): void {
    if (timer) clearTimeout(timer)
    timer = 0
    if (!buf.length) return
    const b = buf
    buf = []
    bytes = 0
    api.send(b)
  }

  /** `ready`: masked and rate-limited already (the held changes). */
  function emit(ev: RrwebEvent, ready?: boolean): void {
    if (!live) return
    if (total > PAGE_MAX) {
      live = false
      buf = []
      api.stop('budget')
      return
    }
    if (ev.type === 4 && buf.length) flush() // a new recording (meta + full snapshot) starts its own chunk
    const d = ev.data as { adds?: unknown[]; texts?: unknown[]; attributes?: unknown[] } | null
    if (!ready) {
      if (inl) inl.n = 0
      if (!maskEvent(ev) || !limit.pass(ev)) return
    }
    buf.push(ev)
    // a full snapshot (inlined images included), a console line (≤ 2 KB) or a request: as it will be sent
    const real = ev.type === 2 || ev.type === 6
    const est = real
      ? 60 + JSON.stringify(d).length
      : 120 + (d && d.adds ? d.adds.length * 400 : 0) + (d && d.texts ? d.texts.length * 60 : 0) + (d && d.attributes ? d.attributes.length * 80 : 0)
    const img = inl && !real ? inl.n : 0 // inlined images' bytes (base64 barely compresses)
    if (inl) inl.n = 0
    bytes += est + img
    total += est + img
    if (ev.type === 2 || bytes >= CHUNK) flush()
    else {
      // a click, tap or typing goes soon, unless ingest asked the SDK to send less (flush_s raised the interval)
      const every = api.every()
      arm(ev.type === 3 && d && ACTS.indexOf((d as { source?: number }).source as number) >= 0 && every <= LIMITS.replayFlushMs ? SOON : every)
    }
  }

  /** Flush within `ms`, or sooner when already due sooner. */
  function arm(ms: number): void {
    const at = Date.now() + ms
    if (timer) {
      if (due <= at) return
      clearTimeout(timer)
    }
    due = at
    timer = setTimeout(() => {
      try {
        flush()
      } catch (e) {
        api.report('replay.flush', e)
      }
    }, ms)
  }

  const check = createCheckout(() => {
    if (live && !hid && total < PAGE_MAX / 2)
      try {
        record.takeFullSnapshot(true) // meta + full snapshot through emit, as at the start
      } catch (e) {
        api.report('replay.snap', e)
      }
  }, first)
  first = false

  /** `$hidden` / `$visible` (custom events) in the stream when the tab hides or comes back, as PostHog's "window hidden"
   *  / "window visible": the player skips the hours a hidden tab shows one frozen frame. */
  function mark(): void {
    const h = document.visibilityState === 'hidden'
    if (h !== hid && live) {
      hid = h
      emit({ type: 5, timestamp: Date.now(), data: { tag: h ? '$hidden' : '$visible', payload: {} } }, true)
    }
  }

  const stop = record({
    ...opts,
    emit: (e) => {
      try {
        emit(e as unknown as RrwebEvent)
      } catch (x) {
        api.report('replay.emit', x)
      }
    },
    errorHandler: (e: unknown) => {
      api.report('rrweb', e) // rrweb's own errors are counted and reported; the host page's are never touched
      return true
    },
  })
  // a recording that starts hidden says so (a restart from a background tab: a masking change, another person), and
  // one that starts after a hidden stop says it's back
  if (document.visibilityState === 'hidden') hid = false
  mark()
  const vis = (): void => {
    try {
      mark()
    } catch (e) {
      api.report('replay.mark', e)
    }
  }
  document.addEventListener('visibilitychange', vis)
  const every = setInterval(check.tick, CHECKOUT_MS)
  // console and network: both the site (remote config, read again on every line: a later config turns it off) and the
  // page (init options) must allow each
  let ins: InspectHandle | null = null
  const o = api.opts
  const net = o.network
  const allow = (k: 'console' | 'network'): boolean => {
    const c = api.cfg()
    return !!c && c[k] === true && o[k] !== false
  }
  if (loadInspect && (allow('console') || allow('network')))
    loadInspect().then(
      (start) => {
        if (!live) return
        // an exception here (a frozen console, say) would otherwise surface as the page's unhandled rejection
        try {
          ins = start({
            get console() {
              return allow('console')
            },
            get network() {
              return allow('network')
            },
            star: api.level === 'text',
            fresh: api.fresh,
            keep: net && typeof net === 'object' && Array.isArray(net.keepParams) ? net.keepParams.filter((k) => typeof k === 'string').slice(0, 20) : [],
            push: (e) => {
              try {
                emit(e)
              } catch (x) {
                api.report('inspect.emit', x)
              }
            },
            report: api.report,
            scrub,
            seg,
          })
        } catch (e) {
          api.report('inspect.start', e)
        }
      },
      (e: unknown) => api.report('inspect.load', e), // blocked or offline: the recording goes on without them
    )
  return {
    flush() {
      limit.drain() // a flush from outside is a pagehide or a hide: what's held goes with it, and the hide's marker
      mark()
      flush()
    },
    stop() {
      document.removeEventListener('visibilitychange', vis)
      clearInterval(every)
      limit.drain()
      if (ins) ins.stop() // finished requests waiting for their timings go out with this last chunk
      ins = null
      live = false
      if (stop) stop()
      flush()
    },
  }
}

/** When to take a fresh full snapshot. `seen`: each event the recorder emits, with the nodes it carries (a full
 *  snapshot's, a mutation's adds) and its incremental source; `tick`: every CHECKOUT_MS. `burst`: watch for the first
 *  burst (the page load's first recording only), for GROWN_WITHIN ms. `take` checks what it can't (the tab visible, the
 *  budget). */
export function createCheckout(take: () => void, burst: boolean): { seen: (type: number, n: number, source?: number) => void; tick: () => void } {
  let nodes = 0 // in the last full snapshot
  let added = 0 // since the first
  let until = burst ? Date.now() + GROWN_WITHIN : 0 // 0 once the snapshot after the first burst is on its way (or none)
  let input = false // the visitor clicked, typed or scrolled since the last full snapshot
  return {
    seen(type, n, source) {
      if (type === 2) {
        nodes = n
        input = false
      } else if (type === 3) {
        if (INPUT.indexOf(source as number) >= 0) input = true
        if (Date.now() < until && (added += n) > nodes) {
          until = 0
          setTimeout(take, GROWN_MS)
        }
      }
    },
    tick() {
      if (input) take()
    },
  }
}

type Attrs = { id: number; attributes: Record<string, unknown> }

/** The attribute-change limit (BURST, RATE, HOLD_MS). `pass` thins an event in place and says whether anything is
 *  left of it: only a change that is attributes alone is thinned (adds, removes and text keep the replay's tree whole).
 *  Once an element has something held, its later changes wait too, so they never go out of order; what's held is
 *  merged per element and handed to `release` within HOLD_MS, or first when a change that isn't thinned touches the
 *  element (or `one` is called for it: an inlined image's late src). `drain` hands over everything now (a flush at pagehide, the end); a full snapshot drops it (the snapshot
 *  has the latest of everything). */
export function createLimit(release: (a: Attrs[]) => void): { pass: (ev: RrwebEvent) => boolean; drain: () => void; one: (id: number) => void } {
  let tokens = new Map<number, number[]>()
  let held = new Map<number, Record<string, unknown>>()
  let timer: ReturnType<typeof setTimeout> | 0 = 0
  const room = (id: number, t: number): boolean => {
    let b = tokens.get(id)
    if (!b) {
      if (tokens.size > 20000) tokens = new Map()
      tokens.set(id, (b = [BURST, t]))
    }
    b[0] = Math.min(BURST, b[0]! + ((t - b[1]!) * RATE) / 1000)
    b[1] = t
    return b[0] >= 1 && b[0]-- > 0
  }
  const one = (id: number): void => {
    const attributes = held.get(id)
    if (attributes) held.delete(id), release([{ id, attributes }])
  }
  const drain = (): void => {
    if (timer) clearTimeout(timer)
    timer = 0
    const out: Attrs[] = []
    held.forEach((attributes, id) => out.push({ id, attributes }))
    held = new Map()
    if (out.length) release(out)
  }
  const hold = (m: Attrs): false => {
    const v0 = m.attributes.style
    const h0 = held.get(m.id)
    // a whole style string, then a diff of it: the diff only means something on top of the string, which goes first
    if (h0 && typeof h0.style == 'string' && v0 && typeof v0 == 'object') one(m.id)
    const h = held.get(m.id) || {}
    for (const k in m.attributes) {
      const v = m.attributes[k]
      const o = h[k]
      // a style diff on a held diff: the later one wins property by property
      h[k] = v && o && typeof v == 'object' && typeof o == 'object' ? Object.assign({}, o, v) : v
    }
    held.set(m.id, h)
    if (!timer) timer = setTimeout(drain, HOLD_MS)
    return false
  }
  return {
    drain,
    one,
    pass(ev) {
      if (ev.type === 2) held = new Map()
      const d = ev.data as { source?: number; adds?: unknown[]; removes?: unknown[]; texts?: unknown[]; attributes?: Attrs[] } | null
      if (ev.type !== 3 || !d || d.source !== 0 || !d.attributes) return true
      if ((d.adds && d.adds.length) || (d.removes && d.removes.length) || (d.texts && d.texts.length)) {
        for (const m of d.attributes) one(m.id) // older than this change: before it
        return true
      }
      d.attributes = d.attributes.filter((m) => (!held.has(m.id) && room(m.id, ev.timestamp)) || hold(m))
      return d.attributes.length > 0
    },
  }
}
