// Agent signals: running per-page aggregates, O(1) per input event, no
// coordinate streams. The features are the lab's: action-gap irregularity (from `acts`), click offset from the target
// centre, fast flicks, approach points per click, press and hover times, 100 px wheel notches, typing cadence.
// The client never labels a visitor; the server combines pages and decides.

import type { Sig } from './protocol'

// Statistics helpers (only the extras chunk needs them, so they stay out of the core)

export function median(a: number[]): number | undefined {
  if (!a.length) return undefined
  const s = a.slice().sort((x, y) => x - y)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1]! + s[m]!) / 2
}

/** Coefficient of variation (population standard deviation / mean); needs at least 3 values. */
export function cv(a: number[]): number | undefined {
  if (a.length < 3) return undefined
  let sum = 0
  for (const v of a) sum += v
  const mean = sum / a.length
  if (mean <= 0) return undefined
  let sq = 0
  for (const v of a) sq += (v - mean) * (v - mean)
  return Math.sqrt(sq / a.length) / mean
}

/** Push onto a bounded array (keeps the first `cap` values; aggregates stay O(1) memory per page). */
export function push(a: number[], v: number, cap = 200): void {
  if (a.length < cap) a.push(v)
}

export const r2 = (v: number | undefined): number | undefined => (v === undefined ? v : Math.round(v * 100) / 100)

interface Pt {
  x: number
  y: number
  t: number
}

export interface Signals {
  move(x: number, y: number, t: number, type: string): void
  down(t: number): void
  up(t: number): void
  click(x: number, y: number, t: number, rect: { left: number; top: number; width: number; height: number } | null, trusted: boolean): void
  key(t: number, backspace: boolean, trusted: boolean): void
  input(t: number, inserted: number): void
  wheel(dy: number, mode: number, t: number): void
  scroll(y: number, t: number, vh: number): void
  /** A scroll inside an element (not the page) that moved it vertically, at most one a frame. */
  inner(t: number): void
  copy(): void
  paste(): void
  visibility(hidden: boolean, t: number): void
  blur(): void
  /** Any input since the last summary. */
  dirty(): boolean
  summary(t: number): Sig
  reset(t: number): void
}

export function createSignals(start: number): Signals {
  let s0 = start
  let ttfi: number | undefined
  let ptype: Sig['pointer'] = 'none'
  let moves = 0, steps = 0, flicks = 0, clicks = 0, noApproach = 0, offLt3 = 0, pressLt25 = 0
  let wheel = 0, wheel100 = 0, scrolls = 0, inner = 0, bursts = 0, jumps = 0, keys = 0, bs = 0, inserts = 0
  let trusted = 0, untrusted = 0, copies = 0, pastes = 0, hiddenMs = 0, hides = 0, blurs = 0
  let dirs = [0, 0, 0, 0, 0, 0, 0, 0]
  let ring: Pt[] = []
  let last: Pt | null = null
  let lastRaw = 0, downAt = 0, lastKey = 0, lastInput = -1e9, lastScrollT = -1e9, lastY: number | null = null, hiddenAt = 0
  let npts: number[] = [], straight: number[] = [], turn: number[] = [], hover: number[] = [], offs: number[] = []
  let press: number[] = [], iki: number[] = [], dys: number[] = [], acts: number[] = []
  let changed = false

  const first = (t: number): void => {
    changed = true
    if (ttfi === undefined) ttfi = Math.max(0, t - s0)
  }
  const act = (t: number): void => push(acts, Math.max(0, Math.round(t - s0)))

  function reset(t: number): void {
    s0 = t
    ttfi = undefined
    moves = steps = flicks = clicks = noApproach = offLt3 = pressLt25 = 0
    wheel = wheel100 = scrolls = inner = bursts = jumps = keys = bs = inserts = 0
    trusted = untrusted = copies = pastes = hiddenMs = hides = blurs = 0
    dirs = [0, 0, 0, 0, 0, 0, 0, 0]
    ring = []
    last = null
    npts = []; straight = []; turn = []; hover = []; offs = []; press = []; iki = []; dys = []; acts = []
    lastInput = lastScrollT = -1e9
    lastY = null
    if (hiddenAt) hiddenAt = t
    changed = false
  }

  return {
    move(x, y, t, type) {
      lastRaw = t
      if (type === 'mouse' || type === 'touch' || type === 'pen') ptype = type
      if (last && t - last.t < 100) return // resample to 10 Hz: one comparison for most events
      first(t)
      moves++
      const p = { x, y, t }
      if (last && t - last.t <= 1000) {
        const dx = x - last.x
        const dy = y - last.y
        const d = Math.sqrt(dx * dx + dy * dy)
        steps++
        if (d > 300) flicks++
        if (d > 1) dirs[Math.floor(((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * 8) % 8]!++
      }
      last = p
      ring.push(p)
      if (ring.length > 20) ring.shift()
    },
    down(t) {
      first(t)
      downAt = t
    },
    up(t) {
      if (downAt && t - downAt < 2000) {
        push(press, t - downAt)
        if (t - downAt < 25) pressLt25++
      }
      downAt = 0
    },
    click(x, y, t, rect, isTrusted) {
      first(t)
      clicks++
      if (isTrusted) trusted++
      else untrusted++
      act(t)
      const pts = ring.filter((p) => t - p.t <= 2000 && p.t <= t)
      push(npts, pts.length)
      if (pts.length < 2) noApproach++
      else {
        let path = 0
        const ang: number[] = []
        for (let i = 1; i < pts.length; i++) {
          const a = pts[i - 1]!
          const b = pts[i]!
          path += Math.hypot(b.x - a.x, b.y - a.y)
          if (i >= 2) {
            const z = pts[i - 2]!
            const v1x = a.x - z.x, v1y = a.y - z.y, v2x = b.x - a.x, v2y = b.y - a.y
            if (Math.hypot(v1x, v1y) > 1 && Math.hypot(v2x, v2y) > 1) {
              let d = Math.atan2(v2y, v2x) - Math.atan2(v1y, v1x)
              d = ((d + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI
              ang.push(Math.abs(d))
            }
          }
        }
        const chord = Math.hypot(pts[pts.length - 1]!.x - pts[0]!.x, pts[pts.length - 1]!.y - pts[0]!.y)
        if (path > 5) push(straight, chord / path)
        if (ang.length) push(turn, ang.reduce((s, v) => s + v, 0) / ang.length)
      }
      if (lastRaw && t - lastRaw <= 3000) push(hover, t - lastRaw)
      if (rect && rect.width > 0 && rect.height > 0) {
        const off = Math.hypot((x - (rect.left + rect.width / 2)) / (rect.width / 2), (y - (rect.top + rect.height / 2)) / (rect.height / 2))
        push(offs, off)
        if (off < 0.03) offLt3++
      }
    },
    key(t, backspace, isTrusted) {
      first(t)
      keys++
      if (backspace) bs++
      if (isTrusted) trusted++
      else untrusted++
      if (lastKey && t - lastKey < 3000) push(iki, t - lastKey)
      lastKey = t
    },
    input(t, inserted) {
      first(t)
      if (t - lastInput > 1500) act(t)
      lastInput = t
      if (inserted >= 5) inserts++
    },
    wheel(dy, mode, t) {
      first(t)
      wheel++
      if (mode === 0 && dy !== 0 && dy % 100 === 0) wheel100++
    },
    scroll(y, t, vh) {
      const dy = lastY === null ? 0 : Math.abs(y - lastY)
      lastY = y
      if (!dy) return
      first(t)
      scrolls++
      push(dys, dy)
      if (vh > 0 && dy >= vh) jumps++
      if (t - lastScrollT > 700) {
        bursts++
        act(t)
      }
      lastScrollT = t
    },
    inner(t) {
      first(t)
      inner++
    },
    copy() {
      copies++
      changed = true
    },
    paste() {
      pastes++
      changed = true
    },
    visibility(hidden, t) {
      if (hidden) {
        hides++
        hiddenAt = t
      } else if (hiddenAt) {
        hiddenMs += t - hiddenAt
        hiddenAt = 0
      }
      changed = true
    },
    blur() {
      blurs++
    },
    dirty: () => changed,
    summary(t) {
      changed = false
      let n = 0
      for (const c of dirs) n += c
      let h = 0
      if (n) for (const c of dirs) if (c) h -= (c / n) * Math.log2(c / n)
      const sig: Sig = {
        page_ms: Math.max(0, Math.round(t - s0)),
        pointer: ptype,
        moves,
        steps,
        flicks,
        clicks,
        no_approach: noApproach,
        offset_lt3: offLt3,
        press_lt25: pressLt25,
        wheel,
        wheel_100: wheel100,
        scrolls,
        inner_scrolls: inner,
        scroll_bursts: bursts,
        scroll_jumps: jumps,
        keys,
        backspaces: bs,
        inserts,
        trusted_share: trusted + untrusted ? r2(trusted / (trusted + untrusted))! : 1,
        acts: acts.slice(),
        copies,
        pastes,
        hidden_ms: Math.round(hiddenMs + (hiddenAt ? t - hiddenAt : 0)),
        hides,
        blurs,
      }
      const opt: [keyof Sig, number | undefined][] = [
        ['ttfi_ms', ttfi === undefined ? undefined : Math.round(ttfi)],
        ['dir_entropy', n >= 5 ? r2(h) : undefined],
        ['straight_med', r2(median(straight))],
        ['turn_med', r2(median(turn))],
        ['move_per_click_med', median(npts)],
        ['offset_med', r2(median(offs))],
        ['press_ms_med', median(press)],
        ['hover_ms_med', median(hover)],
        ['scroll_dy_med', median(dys)],
        ['iki_med', median(iki)],
        ['iki_cv', r2(cv(iki))],
      ]
      for (const [k, v] of opt) if (v !== undefined) (sig as unknown as Record<string, number>)[k] = v
      return sig
    },
    reset,
  }
}
