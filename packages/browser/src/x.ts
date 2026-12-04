// The extras chunk: agent signals, autocapture, web vitals, automation hints, the offline queue and the replay
// controller (replayctl.ts). The core starts loading it at init (CDN: x-<hash>.js with Subresource Integrity; npm: a
// dynamic import) and forwards DOM events to it. Events that arrive before it loads wait in the core's bounded early
// buffer and are replayed here with `late` set, so the first interactions of a page (the ones agents make fastest)
// are not lost.

import type { XApi, XHandle } from './types'
import { createAuto } from './auto'
import { createReplay } from './replayctl'
import { readAutomation } from './automation'
import { openQueue } from './idb'
import { isSensitive } from './mask'
import { createSignals } from './signals'
import { watchVitals } from './vitals'
import { hasReporter, setReporter } from './util'

type H = (e: never, t: number, extra: unknown, late: boolean) => void

let hinted = false
/** The page's Content-Security-Policy blocked one of the SDK's own requests (ingest, config or a chunk): say once,
 *  in plain words, what to add. The core buffers early events, so a block at init still arrives here. */
function cspHint(e: SecurityPolicyViolationEvent): void {
  const u = e.blockedURI || ''
  if (hinted || !/\/v1\/(batch|config)|\/sdk\/|api\.ionblink\.com/.test(u)) return
  hinted = true
  const d = e.effectiveDirective || 'connect-src'
  const m = /^[a-z][\w+.-]*:\/\/[^/?#]+/i.exec(u) // the origin; anything else is shown as it came
  const o = m ? m[0] : u
  console.warn('[ionblink] Your Content-Security-Policy blocked ' + o + '. Add it to ' + d + ' (and to script-src if you load the SDK from it).')
}

export function start(api: XApi, navStart: number): XHandle {
  // the CDN chunk carries its own copy of util: errors here are reported through the core
  if (!hasReporter()) setReporter(api.report)
  const sig = createSignals(navStart)
  const auto = createAuto(api)
  const rp = createReplay(api)
  const vit = typeof PerformanceObserver !== 'undefined' ? watchVitals() : null
  const c = api.collect
  // page engagement: visible time, gaps between inputs capped at 5 s; and the deepest scroll
  let eng = 0
  let lastA = 0
  let maxY = window.scrollY || 0
  let vis = document.visibilityState !== 'hidden'
  let frame = 0
  const act = (t: number): void => {
    if (!vis) return
    if (lastA) eng += Math.min(Math.max(0, t - lastA), 5000)
    lastA = t
  }
  // the visitor's own input (pointer, keys, wheel): an element's scroll counts only within 1 s of it
  let lastIn = 0
  const inp = (t: number): void => {
    lastIn = t
    act(t)
  }
  // scrolls inside elements (React Native Web and app shells scroll a div, not the page): the core forwards the page's
  // own only. Counted when the element moved vertically (a horizontal carousel doesn't), one a frame, and within 1 s of
  // input or of this element's last counted scroll (a touch drag sends no pointer events once the browser scrolls, and
  // momentum outlasts it): a chat view scrolling itself to the bottom on mount, or a ticker, isn't the visitor. When the
  // page itself never scrolled, its depth is the deepest of its tallest scrolled container (at least half the viewport).
  // Unguarded: nothing in it can throw, and guard would ship in the npm build's shared chunk.
  const pct = (y: number, h: number, total: number): number => Math.min(100, Math.round(((y + h) / (total || 1)) * 100))
  const tops = new WeakMap<Element, number>()
  let iel: Element | null = null, ilast: Element | null = null, iframe = 0, ilt = 0, ih = 0, ipct = 0
  document.addEventListener('scroll', (e: Event) => {
    if (!(e.target instanceof Element)) return // the document's own: the core's
    iel = e.target
    if (!iframe) iframe = requestAnimationFrame(() => {
      iframe = 0
      const el = iel!
      const y = el.scrollTop
      const h = el.clientHeight
      const t = Date.now() // the core's clock
      if (y === (tops.get(el) || 0)) return
      tops.set(el, y)
      if (t - lastIn > 1000 && (el !== ilast || t - ilt > 1000)) return
      ilast = el
      ilt = t
      act(t)
      if (c()) sig.inner(t)
      if (h * 2 < window.innerHeight || h < ih) return
      if (h > ih) ipct = 0
      ih = h
      ipct = Math.max(ipct, pct(y, h, el.scrollHeight))
    })
  }, { capture: true, passive: true })
  const page = () => ({
    engaged_ms: Math.round(eng),
    scroll_pct: !maxY && ipct ? ipct : pct(maxY, window.innerHeight, document.documentElement.scrollHeight),
  })
  const h: Record<string, H> = {
    pointermove: (e: PointerEvent, t) => {
      inp(t)
      if (c()) sig.move(e.clientX, e.clientY, t, e.pointerType)
    },
    pointerdown: (e: PointerEvent, t) => {
      inp(t)
      if (!c()) return
      sig.down(t)
      if (e.pointerType) sig.move(e.clientX, e.clientY, t, e.pointerType)
    },
    pointerup: (_e: Event, t) => c() && sig.up(t),
    click: (e: MouseEvent, t, box, late) => {
      inp(t)
      const rect = auto.click(e, t, box as DOMRect | null, late)
      if (c()) sig.click(e.clientX, e.clientY, t, rect, e.isTrusted)
    },
    // never-captured fields (password, card, otp, email, phone): no key timing either
    keydown: (e: KeyboardEvent, t) => {
      inp(t)
      auto.key(e, t)
      if (c() && !isSensitive(e.target as Element)) sig.key(t, e.key === 'Backspace', e.isTrusted)
    },
    input: (e: InputEvent, t) => {
      inp(t)
      auto.input(e, t)
      if (!c() || isSensitive(e.target as Element)) return
      sig.input(t, typeof e.data === 'string' ? e.data.length : e.inputType && e.inputType.indexOf('insertFrom') === 0 ? 5 : 0)
    },
    wheel: (e: WheelEvent, t) => {
      inp(t)
      if (c()) sig.wheel(e.deltaY, e.deltaMode, t)
    },
    scroll: (_e: Event, t) => {
      act(t)
      auto.scroll(t)
      // the position is read once per frame, in the frame's own rendering step, never inside the scroll handler
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0
        const y = window.scrollY || 0
        if (y > maxY) maxY = y
        if (c()) sig.scroll(y, t, window.innerHeight)
      })
    },
    copy: (e: ClipboardEvent, t) => {
      auto.copy(e, t)
      if (c()) sig.copy()
    },
    paste: (e: ClipboardEvent, t) => {
      auto.paste(e, t)
      if (c()) sig.paste()
    },
    focusin: (e: FocusEvent, t) => auto.field(e.target, 'focus', t),
    focusout: (e: FocusEvent, t) => auto.field(e.target, 'blur', t),
    submit: (e: Event, t) => auto.submit(e, t),
    selectionchange: (_e: Event, t) => auto.selection(t),
    error: (e: Event) => e instanceof ErrorEvent && auto.error(e),
    unhandledrejection: (e: PromiseRejectionEvent) => auto.rejection(e),
    securitypolicyviolation: (e: SecurityPolicyViolationEvent) => {
      // a report-only policy blocked nothing: no error, no hint (one site's warned "blocked" while its batches got 202s)
      if (e.disposition === 'report') return
      auto.csp(e)
      cspHint(e)
    },
    blur: () => c() && sig.blur(),
    visibilitychange: (_e: Event, t, hidden) => {
      vis = !hidden
      lastA = 0
      // (a page leaving hides first, so a dead-click check pending for a click before it stops: auto.ts)
      if (hidden) auto.hide(t)
      if (c()) sig.visibility(!!hidden, t)
    },
    // `bf`: the page came back from the back/forward cache. The player is showing the page visited since, so the
    // recording starts again with a full snapshot of this one (a no-op when it isn't recording)
    nav: (_e: Event, t, bf) => {
      if (bf) rp.restart()
      eng = lastA = 0
      maxY = window.scrollY || 0
      ih = ipct = 0
      sig.reset(t)
    },
  }
  return {
    ev(type, e, t, extra, late) {
      const f = h[type]
      if (f) f(e as never, t, extra, late)
    },
    dirty: sig.dirty,
    // a page hidden for good without a pagehide (in-app browsers, a killed tab) sends no $page_leave: its last
    // $signals carries the depth and engaged time instead
    summary: (t) => ({ ...sig.summary(t), ...page() }),
    page,
    vitals: () => (vit ? vit.read() : {}),
    automation: readAutomation,
    queue: (name) => openQueue(name),
    replay: rp,
  }
}
