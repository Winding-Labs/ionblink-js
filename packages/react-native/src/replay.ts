// Session replay on phones: masked screenshots from the native module (ios/, android/), played by any rrweb 2.x
// player. The recorder decides when to look, turns frames and touches into rrweb events, and hands them to the sender,
// which posts them on the replay lane (PROTOCOL.md) like the web's chunks. Pure logic with injected deps, so it runs in
// bun tests.
//
// What a recording is, in rrweb terms, is shared with the server and the web SDK: phone-replay.ts (synced from
// packages/shared). Touch moves go at most one every 50 ms.
//
// When it looks (the native side answers `same` without encoding when nothing changed). The numbers are the remote
// config's `replay.phone` knobs (consent.ts phoneKnobs; defaults in brackets), read at each look:
//   - every `frame_ms` [1 s] while the screen changes; after 3 unchanged looks the gap doubles, up to `idle_ms` [8 s];
//   - 600 ms after a screen change and 500 ms after a finger lifts (the result of the tap), outside that rhythm;
//   - 250 ms after a look the native side refused because the screen was moving (a transition, a scroll), and 600 ms
//     after one it refused as `settling`, both at full rate and neither counted as unchanged. `settling`: a masked view
//     the previous walk found is gone (or there was no previous walk: the first look after start or resume, which
//     `fresh` tells the native side), so the screen may still show its pixels with no mask over them;
//   - never while paused (the background, or the app's pauseReplay(): a look already out when the pause begins is
//     dropped, since its pixels may be the screen being hidden), while a finger is dragging (the frame would tear), or
//     when the main-thread bank is empty:
//     captures may spend `budget_ms` [20 ms] of main-thread time per second, up to three seconds' worth (the native
//     side measures it). A look dearer than the whole bank waits for a full bank, so a slow phone looks less often.

import { MOBILE_REPLAY_TAG, type MaskLevel, type PhoneReplayConfig } from './protocol'
import { PHONE_REPLAY } from './consent'
import { frameSrc, phoneFrame, phoneMoves, phoneScreen, phoneSnapshot, phoneTouch, RR } from './phone-replay'

export { frameDocument } from './phone-replay'
export const REPLAY_MARK = MOBILE_REPLAY_TAG

/** What the native module answers for one look (null: nothing to capture now, e.g. no window). */
export interface NativeFrame {
  /** the screen didn't change since `lastHash`: nothing encoded */
  same?: boolean
  /** no frame, and why (`moving`: masked content in motion, so its masks can't be trusted; `settling`: a mask rect of
   * the previous walk is missing from this one, or there was no previous walk (the first look, or the first after a
   * resume): a masked view just went away and the screen may still show it, unmasked; `views`: too many to be sure of
   * the masks; `secure`: FLAG_SECURE; `copy`, `draw`, `encode`) */
  dropped?: string
  /** base64 image (WebP; JPEG on iOS without libwebp) */
  data?: string
  mime?: string
  /** image pixels */
  w?: number
  h?: number
  /** screen points (dp) */
  sw?: number
  sh?: number
  hash?: string
  /** main-thread ms, and ms on the encoding thread */
  ms?: number
  bgMs?: number
  bytes?: number
  masks?: number
  /** rects (points: x, y, w, h) where touches aren't recorded: secure fields and views marked no-capture */
  noTouch?: number[][]
  classes?: Record<string, number>
  /** debug: each mask over a quarter of the screen, as "Class WxH@x,y" (a screen that comes out all grey says why) */
  big?: string[]
}

export interface ReplayNative {
  /** `fresh`: the first look after start or resume, so the native side forgets its previous walk (and answers
   *  `settling`) */
  capture(o: { maxWidth: number; quality: number; mask: MaskLevel; lastHash: string | null; debug: boolean; fresh: boolean }): Promise<NativeFrame | null>
  info?(): { v?: number; format?: string; platform?: string } | null
}

export interface RrEvent {
  type: number
  data: unknown
  timestamp: number
}

export interface ReplayStats {
  looks: number
  frames: number
  same: number
  dropped: number
  bytes: number
  main_ms: number
  max_main_ms: number
  bg_ms: number
  touches: number
}

export interface RecorderDeps {
  native: ReplayNative
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
  mask: MaskLevel
  platform: string
  /** the current screen (route pattern) */
  screen(): string | undefined
  /** rrweb events out, in time order */
  emit(e: RrEvent): void
  /** a native failure (counted, never thrown into the app) */
  report(where: string, e: unknown): void
  debug?: boolean
  log?(...a: unknown[]): void
  /** the remote config's phone knobs, read at each look (defaults: PHONE_REPLAY) */
  knobs?(): Required<PhoneReplayConfig>
}

export interface Recorder {
  start(): void
  stop(): void
  pause(): void
  resume(): void
  screen(name: string): void
  touch(phase: 'start' | 'move' | 'end' | 'cancel', x: number, y: number, t: number): void
  stats(): ReplayStats
  /** true once the first frame is out */
  live(): boolean
}

const SCREEN_MS = 600
const LIFT_MS = 500
const MOVING_RETRY_MS = 250
const SETTLING_RETRY_MS = 600
const MOVE_MS = 50
const CHECKOUT_MS = 60_000

export function createRecorder(d: RecorderDeps): Recorder {
  const knobs = (): Required<PhoneReplayConfig> => (d.knobs ? d.knobs() : PHONE_REPLAY)
  let on = false
  let paused = false
  let timer: unknown = null
  let due = 0
  let inflight = false
  /** bumped by each pause: a look that started before it is dropped when it lands */
  let epoch = 0
  let gap = knobs().frame_ms
  let unchanged = 0
  let bank = knobs().budget_ms * 3
  let bankAt = d.now()
  let cost = 0
  let lastHash: string | null = null
  /** the next look is the first since start or resume */
  let fresh = true
  let src = ''
  let size = { w: 0, h: 0 }
  let full = true
  let fullAt = 0
  let noTouch: number[][] = []
  let down = false
  let moved = false
  let moves: { x: number; y: number; t: number }[] = []
  let moveAt = 0
  let screenName: string | undefined
  const st: ReplayStats = { looks: 0, frames: 0, same: 0, dropped: 0, bytes: 0, main_ms: 0, max_main_ms: 0, bg_ms: 0, touches: 0 }
  const dbg = (...a: unknown[]): void => {
    if (d.debug && d.log) d.log('[ionblink] replay', ...a)
  }

  function schedule(ms: number): void {
    if (!on || paused) return
    const at = d.now() + ms
    if (timer && due <= at) return // an earlier look is already due
    if (timer) d.clearTimeout(timer)
    due = at
    timer = d.setTimeout(() => {
      timer = null
      look()
    }, ms)
  }

  function inside(x: number, y: number): boolean {
    for (const r of noTouch) if (r.length >= 4 && x >= r[0]! && y >= r[1]! && x <= r[0]! + r[2]! && y <= r[1]! + r[3]!) return true
    return false
  }

  function flushMoves(): void {
    if (!moves.length) return
    d.emit(phoneMoves(moves))
    moves = []
  }

  function frame(f: NativeFrame, t: number): void {
    if (!f.data || !f.mime || !f.sw || !f.sh) return
    const w = Math.round(f.sw)
    const h = Math.round(f.sh)
    const url = frameSrc(f.mime, f.data)
    src = url
    lastHash = f.hash || null
    noTouch = Array.isArray(f.noTouch) ? f.noTouch : []
    st.frames++
    st.bytes += f.bytes || f.data.length
    if (full || w !== size.w || h !== size.h || t - fullAt >= CHECKOUT_MS) snapshot(t, w, h)
    else d.emit(phoneFrame(t, url))
  }

  function snapshot(t: number, w: number, h: number): void {
    flushMoves()
    size = { w, h }
    full = false
    fullAt = t
    for (const e of phoneSnapshot(t, { href: screenName || d.screen() || '/', src, w, h, platform: d.platform, mask: d.mask })) d.emit(e)
  }

  function look(): void {
    if (!on || paused || inflight) return
    const t = d.now()
    const k = knobs()
    const rate = k.budget_ms / 1000
    const max = k.budget_ms * 3
    bank = Math.min(max, bank + (t - bankAt) * rate)
    bankAt = t
    if (down && moved) return schedule(250) // dragging: wait for the finger
    // wait until the bank holds one look (a look dearer than the whole bank waits for a full bank, never forever)
    const need = Math.min(cost, max)
    if (bank < need) return schedule(Math.ceil((need - bank) / rate))
    inflight = true
    st.looks++
    const ep = epoch
    let p: Promise<NativeFrame | null>
    try {
      p = d.native.capture({ maxWidth: k.max_width, quality: k.quality, mask: d.mask, lastHash: src ? lastHash : null, debug: !!d.debug && st.looks <= 3, fresh })
      fresh = false
    } catch (e) {
      inflight = false
      d.report('replay.capture', e)
      return schedule(k.idle_ms)
    }
    p.then(
      (f) => {
        inflight = false
        if (!on) return
        if (f && typeof f.ms === 'number') {
          cost = cost ? cost * 0.7 + f.ms * 0.3 : f.ms // smoothed: one slow look doesn't set the pace
          bank -= f.ms
          st.main_ms += f.ms
          if (f.ms > st.max_main_ms) st.max_main_ms = f.ms
        }
        if (paused || ep !== epoch) return schedule(SCREEN_MS) // paused since it started: its picture is dropped
        if (f && typeof f.bgMs === 'number') st.bg_ms += f.bgMs
        if (f && f.classes) dbg('views', f.classes)
        if (f && f.big && f.big.length) dbg('big masks', f.big)
        if (f && (f.dropped === 'moving' || f.dropped === 'settling')) {
          st.dropped++
          // look again once it settles, at full rate (the bank still paces it), not counted as unchanged
          return schedule(f.dropped === 'moving' ? MOVING_RETRY_MS : SETTLING_RETRY_MS)
        }
        if (!f || f.dropped) {
          if (f) st.dropped++
          dbg('no frame', f && f.dropped)
          unchanged++
        } else if (f.same) {
          st.same++
          unchanged++
          if (full && src && size.w) snapshot(t, size.w, size.h) // a new screen (or a checkout) with the same pixels
        } else {
          unchanged = 0
          frame(f, t)
        }
        const kn = knobs()
        gap = unchanged >= 3 ? Math.min(kn.idle_ms, gap * 2) : kn.frame_ms
        schedule(gap)
      },
      (e: unknown) => {
        inflight = false
        d.report('replay.capture', e)
        schedule(knobs().idle_ms)
      },
    )
  }

  /** Something happened: look soon, and at full rate again. */
  function poke(ms: number): void {
    unchanged = 0
    gap = knobs().frame_ms
    schedule(ms)
  }

  return {
    start() {
      if (on) return
      on = true
      paused = false
      full = true
      fresh = true
      screenName = d.screen()
      schedule(0)
    },
    stop() {
      on = false
      if (timer) d.clearTimeout(timer)
      timer = null
      flushMoves()
      src = ''
      lastHash = null
    },
    pause() {
      if (!on || paused) return
      flushMoves()
      paused = true
      epoch++
      down = false // a finger that lifts while paused is never seen
      moved = false
      if (timer) d.clearTimeout(timer)
      timer = null
    },
    resume() {
      if (!on || !paused) return
      paused = false
      full = true // a whole new picture after the background (the player may have seeked here)
      fresh = true
      poke(SCREEN_MS)
    },
    screen(name: string) {
      if (name === screenName) return
      screenName = name
      if (!on) return
      flushMoves()
      if (src) d.emit(phoneScreen(d.now(), name))
      full = true
      poke(SCREEN_MS)
    },
    touch(phase, x, y, t) {
      if (!on || paused) return
      if (phase === 'start') {
        down = true
        moved = false
      } else if (phase === 'end' || phase === 'cancel') {
        down = false
        moved = false
      }
      if (!src || inside(x, y)) return // no picture yet, or a field whose touches we never keep
      const rx = Math.round(x)
      const ry = Math.round(y)
      if (phase === 'move') {
        moved = true
        if (t - moveAt < MOVE_MS) return
        moveAt = t
        moves.push({ x: rx, y: ry, t })
        if (moves.length >= 10) flushMoves()
        return
      }
      flushMoves()
      if (phase === 'start') {
        st.touches++
        d.emit(phoneTouch(t, 'start', rx, ry))
        poke(LIFT_MS * 2) // the press state, if the finger stays
      } else {
        d.emit(phoneTouch(t, 'end', rx, ry))
        poke(LIFT_MS)
      }
    },
    stats() {
      return { ...st, main_ms: Math.round(st.main_ms), max_main_ms: Math.round(st.max_main_ms), bg_ms: Math.round(st.bg_ms) }
    },
    live() {
      return !!src
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Sending: chunks on the replay lane
// ---------------------------------------------------------------------------------------------------------------

export interface ChunkIds {
  anon: string
  person?: string
  session: string
}

export interface SenderDeps {
  url(q: { s: string; w: string; q: number; b: string }): string
  fetch(url: string, init: { method: 'POST'; headers: Record<string, string>; body: string }): Promise<{ status: number; headers: { get(n: string): string | null }; text(): Promise<string> }>
  now(): number
  uuid(): string
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
  random(): number
  sdk: { name: 'ionblink-react-native'; v: string }
  /** a chunk was refused for good: 401/403 (stop), or `replay: 'off'` in the answer (quota) */
  off(reason: 'remote_off' | 'refused'): void
  log?(...a: unknown[]): void
}

interface Chunk {
  body: { v: 1; lane: 'replay'; batch: string; sent_at: number; sdk: SenderDeps['sdk']; anon: string; person?: string; session: string; window: string; seq: number; mode: 'replay'; replay: RrEvent[] }
  size: number
  tries: number
  at: number
}

/** Bytes per request as sent: one Queues operation (PROTOCOL.md). A single bigger event (a frame) goes alone. */
const CHUNK_MAX = 60 * 1024
/** Replay waiting in memory at most; past it the oldest chunks go (replay is never written to disk). */
const QUEUE_BYTES = 3 * 1024 * 1024

export interface Sender {
  /** events out of the recorder, under these ids */
  add(e: RrEvent, ids: ChunkIds): void
  /** cut what is buffered into chunks and send */
  flush(): Promise<void>
  /** drop everything unsent (consent withdrawn, replay off) */
  clear(): void
  bytesSent(): number
  queued(): number
}

export function createSender(d: SenderDeps): Sender {
  const window = d.uuid() // one per app launch: the web's tab
  let buf: RrEvent[] = []
  let bufSize = 0
  let bufIds: ChunkIds | null = null
  const seqs: Record<string, number> = {}
  let queue: Chunk[] = []
  let running: Promise<void> | null = null
  let retry: unknown = null
  let timer: unknown = null
  let sent = 0
  let stopped = false

  function cut(): void {
    if (timer) d.clearTimeout(timer)
    timer = null
    if (!buf.length || !bufIds) return
    const ids = bufIds
    const s = ids.session
    let part: RrEvent[] = []
    let size = 0
    const push = (): void => {
      if (!part.length) return
      const seq = seqs[s] || 0
      seqs[s] = seq + 1
      const body: Chunk['body'] = { v: 1, lane: 'replay', batch: d.uuid(), sent_at: 0, sdk: d.sdk, anon: ids.anon, session: s, window, seq, mode: 'replay', replay: part }
      if (ids.person) body.person = ids.person
      queue.push({ body, size, tries: 0, at: 0 })
      part = []
      size = 0
    }
    for (const e of buf) {
      const n = JSON.stringify(e).length
      if (part.length && size + n > CHUNK_MAX - 512) push()
      part.push(e)
      size += n
    }
    push()
    buf = []
    bufSize = 0
    let total = 0
    for (const c of queue) total += c.size
    while (total > QUEUE_BYTES && queue.length > 1) total -= queue.shift()!.size
  }

  async function send1(c: Chunk): Promise<void> {
    const body = JSON.stringify({ ...c.body, sent_at: d.now() })
    let status = 0
    let retryAfter: number | undefined
    let answer: { replay?: string } | undefined
    try {
      const r = await d.fetch(d.url({ s: c.body.session, w: c.body.window, q: c.body.seq, b: c.body.batch }), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
      status = r.status
      const ra = r.headers.get('retry-after')
      if (ra) retryAfter = parseFloat(ra)
      if (status >= 200 && status < 300) {
        try {
          const txt = await r.text()
          answer = txt ? (JSON.parse(txt) as { replay?: string }) : undefined
        } catch (e) {
          answer = undefined // any 2xx is accepted; the body is optional
        }
      }
    } catch (e) {
      status = 0 // offline: retried with backoff
    }
    const i = queue.indexOf(c)
    if (i < 0) return
    if (status >= 200 && status < 300) {
      queue.splice(i, 1)
      sent += body.length
      if (answer && answer.replay === 'off') {
        queue = []
        d.off('remote_off')
      }
    } else if (status === 413 && c.body.replay.length > 1) {
      const mid = c.body.replay.length >> 1
      const s = c.body.session
      const rest: Chunk = { body: { ...c.body, batch: d.uuid(), seq: (seqs[s] = (seqs[s] || 0) + 1) - 1, replay: c.body.replay.slice(mid) }, size: c.size / 2, tries: 0, at: 0 }
      c.body = { ...c.body, replay: c.body.replay.slice(0, mid) }
      c.size = c.size / 2
      queue.splice(i + 1, 0, rest)
    } else if (status === 401 || status === 403) {
      queue = []
      stopped = true
      d.off('refused')
    } else if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      queue.splice(i, 1) // 400, or a 413 on one event: dropped
      if (d.log) d.log('[ionblink] replay chunk dropped', status)
    } else {
      c.tries++
      if (c.tries > 8) queue.splice(i, 1)
      else {
        const base = retryAfter !== undefined && isFinite(retryAfter) ? retryAfter * 1000 : Math.min(2000 * Math.pow(2, c.tries - 1), 300000)
        c.at = d.now() + Math.round(base * (0.5 + d.random()))
      }
    }
  }

  async function drain(): Promise<void> {
    for (;;) {
      if (stopped || !queue.length) return
      const c = queue[0]!
      const wait = c.at - d.now()
      if (wait > 0) {
        if (!retry)
          retry = d.setTimeout(() => {
            retry = null
            void pump()
          }, wait)
        return
      }
      await send1(c)
    }
  }

  function pump(): Promise<void> {
    if (!running)
      running = drain().then(
        () => {
          running = null
        },
        () => {
          running = null
        },
      )
    return running
  }

  return {
    add(e, ids) {
      if (stopped) return
      if (bufIds && (bufIds.session !== ids.session || bufIds.person !== ids.person || bufIds.anon !== ids.anon)) cut()
      bufIds = ids
      buf.push(e)
      bufSize += e.type === RR.FULL || e.type === RR.INCR ? JSON.stringify(e).length : 64
      if (bufSize >= CHUNK_MAX) {
        cut()
        void pump()
      } else if (!timer)
        timer = d.setTimeout(() => {
          timer = null
          cut()
          void pump()
        }, 10_000)
    },
    flush() {
      cut()
      return pump()
    },
    clear() {
      if (timer) d.clearTimeout(timer)
      timer = null
      buf = []
      bufSize = 0
      queue = []
    },
    bytesSent() {
      return sent
    },
    queued() {
      return queue.length + (buf.length ? 1 : 0)
    },
  }
}
