// The React Native / Expo client: all of the SDK's logic, with everything platform-specific injected (`Env`), so it
// runs unchanged in bun tests. rn.ts builds the real Env from react-native and the optional Expo modules.
//
// Modes (protocol.ts CaptureMode): `off`; `basic` (no storage, no ids, no device reads: one id-free beacon per screen
// with event-name counts); `full` (events, identity, lifecycle, taps, agent hints); `replay` (full plus session replay:
// masked screenshots from the native module, replay.ts, only when the site's remote config turns replay on and samples
// this session in; Expo Go and apps without the native module report replay `unsupported`).
// Until the remote config answers (or 3 s pass) the client neither stores nor sends: events wait in memory, then go
// out under whatever mode the region and the consent choice allow.

import {
  LIMITS,
  type BasicBeacon,
  type BatchAnswer,
  type CaptureMode,
  type Event as IbEvent,
  type Json,
  type KillEntry,
  type MaskLevel,
  type MobileAutomation,
  type MobileBatch,
  type MobileContext,
  type Props,
  type PhoneReplayConfig,
  type RemoteConfig,
  type ReplayOffReason,
} from './protocol'
import { choiceToMode, fnv1a, isMode, killLevel as killFor, levelOf, ORDER, parseConfig, PHONE_REPLAY, phoneKnobs, rank, regionAsks, sampledIn, stricter, tzRequiresConsent } from './consent'
import { cleanProps, validName } from './props'
import { createRage } from './rage'
import { createRecorder, createSender, type Recorder, type ReplayNative, type ReplayStats, type Sender } from './replay'
import { scrub, seg } from './scrub'

export const VERSION = '0.1.4'
export const DEFAULT_API = 'https://api.ionblink.com'
/** A new session after 30 minutes without activity, and after 24 hours. */
export const IDLE_MS = 30 * 60 * 1000
export const MAX_MS = 24 * 60 * 60 * 1000
const CHOICE_MS = 183 * 24 * 60 * 60 * 1000
const PEND_MAX = 100
const PEND_MS = 10 * 60 * 1000
const QUEUE_MAX = 50
const QUEUE_AGE_MS = 7 * 24 * 60 * 60 * 1000
const CONFIG_TIMEOUT_MS = 3000
/** How long a remote config holds when it names no `ttl_s` (PROTOCOL.md). */
const CONFIG_TTL_S = 300

/** Any getItem/setItem/removeItem store: AsyncStorage, expo-sqlite's kv-store, an MMKV wrapper. */
export interface KV {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
}

export interface Options {
  /** Where everything goes: an https URL. Default 'https://api.ionblink.com' (or your first-party proxy). */
  apiHost?: string
  /** The most this app captures: 'off', 'basic', 'full' (no replay) or 'replay' (default: replay when the site turns it
   *  on in IonBlink and the session is sampled in). */
  mode?: CaptureMode
  /** Session replay (masked screenshots; needs a development or store build, not Expo Go). `false` turns it off in this
   *  app. `mask` is the least this app masks: 'text' (all text, text inputs and images, as strict as PostHog's
   *  defaults), 'controls' (text inside buttons and links stays visible), 'inputs' (text inputs, sensitive fields, web
   *  views, maps, video, GPU-drawn views, PDFs, native charts, SwiftUI / Jetpack Compose views and views marked
   *  no-capture) or 'off' (the screen as people see it, what they type included: only password, one-time-code and card
   *  fields, text that reads as an API key, token or card number, and views marked no-capture are hidden). The site's
   *  masking level in IonBlink can only make it stricter. Without one, the site's level decides (`off` by default;
   *  'text' if the site sends none). At 'text', any other native view the SDK doesn't know is masked too. */
  replay?: false | { mask?: MaskLevel }
  /** Treat every region as opt-in: 'basic' until consent() grants more. */
  requireConsent?: boolean
  /** Where ids, the consent choice and the offline queue live. Without one, everything lasts one app run. */
  storage?: KV | null
  /** Automatic events. Default all on. */
  autocapture?: boolean | { lifecycle?: boolean; taps?: boolean; errors?: boolean }
  /** Console diagnostics. Default false. */
  debug?: boolean
  /** Called before an app event is queued. Return null to drop it. A throw keeps the event (and is reported). */
  beforeSend?: (e: { name: string; props: Props }) => { name: string; props: Props } | null
}

export type ConsentChoice = CaptureMode | { analytics?: boolean; replay?: boolean }

export interface Person {
  /** Your user id (never an email). A different id than the current one starts a new anonymous id and session. */
  id?: string
  email?: string
  name?: string
  [trait: string]: Json | undefined
}

export interface Ids {
  anon: string
  session: string
  person?: string
}

export interface IonBlinkClient {
  init(key: string, options?: Options): IonBlinkClient
  event(name: string, props?: Props): void
  set(person: Person): void
  identify(id: string, traits?: Props): void
  /** The current screen: a route pattern ('/person/[id]', as expo-router's segments give it), never a path with ids.
   *  A query and a fragment are removed, and a segment with 3+ digits in a row, an `@`, whitespace or over 32
   *  characters becomes ':id' (other token-like ones ':redacted') before the name is used anywhere. */
  screen(name: string): void
  reset(): void
  consent(choice: ConsentChoice): void
  /** Sends what is queued. Resolves after one delivery round; never rejects. */
  flush(): Promise<void>
  /** Resolves when init has read storage and the mode is settled. */
  ready(): Promise<void>
  /** The app's ids in `full` mode; undefined otherwise, and when this device had no secure random source to make them
   *  (then a server must not bind by them: install expo-crypto). */
  ids(): Ids | undefined
  /** The app's ids as request headers for your own API (`x-ionblink-anon`, `x-ionblink-session`; `{}` when `ids()` is
   *  undefined). Send them with the sign-in request; there, ionblink-node's `identify({ userId, ...whoFrom(req.headers) })`
   *  binds this session to the person, and IonBlink shows them as verified. The app's own `identify()` is only a claim. */
  headers(): Record<string, string>
  state(): { mode: CaptureMode; replay: { on: boolean; off_reason?: ReplayOffReason; mask?: MaskLevel; stats?: ReplayStats } }
  /** Stops session replay from looking at the screen until resumeReplay(), for a screen replay must never show (a
   *  document, an ID scan): no frames and no replay touches meanwhile, and a look already under way is dropped. Events
   *  go on. It holds across screens, new sessions and trips to the background until resumeReplay(). */
  pauseReplay(): void
  /** Lets replay look again after pauseReplay() (a whole new picture first). */
  resumeReplay(): void
  /** From the provider's root view: one finished tap (pt, ms). */
  tap(x: number, y: number, downAt: number, upAt: number): void
  /** From the provider's root view: every touch phase (pt, ms), for the replay's touch layer. */
  touch(phase: 'start' | 'move' | 'end' | 'cancel', x: number, y: number, t: number): void
  /** From AppState. */
  appState(state: string): void
  /** From the global JS error handler. */
  error(e: unknown, fatal?: boolean): void
}

export interface HttpResponse {
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
}

/** What the platform provides. */
export interface Env {
  fetch(url: string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string | Uint8Array }): Promise<HttpResponse>
  now(): number
  /** App, OS, device, locale and time zone (read once by the caller and cached there). */
  context(): Pick<MobileContext, 'app' | 'os' | 'device' | 'locale' | 'timezone'>
  /** The IANA time zone alone: the consent guess reads only this before the mode is known. */
  timezone(): string
  /** Cheap robot hints. */
  automation(): Pick<MobileAutomation, 'emulator' | 'testing'>
  /** gzip, when the runtime has CompressionStream. */
  gzip: ((s: string) => Promise<Uint8Array>) | null
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  /** Backoff jitter. Ids come from it only when there is no secure random source (and then aren't handed out). */
  random(): number
  /** A secure random source for when the runtime has no `crypto.getRandomValues` (rn.ts: expo-crypto's native
   *  module): fills `a` and returns true, or returns false when there is none. */
  randomBytes?(a: Uint8Array): boolean
  /** A warning the developer must see (console.warn: a LogBox notice in development). */
  warn?(msg: string): void
  /** Called once by init with the handlers to wire (AppState, ErrorUtils). */
  start?(c: IonBlinkClient): void
  /** The native replay module (masked screenshots), when the app's build has it. */
  replay?: ReplayNative | null
  /** 'ios' | 'android' | 'web' …, for the replay's marker. */
  platform?: string
  log?(...a: unknown[]): void
}

// ---------------------------------------------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------------------------------------------

export { fnv1a }

/** Fills `a` from a cryptographically secure source: the runtime's `crypto.getRandomValues` (built in, or from
 *  react-native-get-random-values), else the Env's (expo-crypto). False when there is none. */
function secureRandom(a: Uint8Array, env: Env): boolean {
  const c = (globalThis as { crypto?: { getRandomValues?(a: Uint8Array): unknown } }).crypto
  try {
    if (c && typeof c.getRandomValues === 'function') {
      c.getRandomValues(a)
      return true
    }
  } catch (e) {
    // a polyfill without its native half throws: try the Env's source
  }
  try {
    return !!env.randomBytes && env.randomBytes(a) === true
  } catch (e) {
    return false // a broken source counts as none
  }
}

const WEAK =
  '[ionblink] No secure random source (crypto.getRandomValues or expo-crypto), so ids fall back to Math.random: ' +
  'headers() and ids() hold them back, and your server cannot verify who is signed in. ' +
  'Fix: npx expo install expo-crypto, then rebuild the app.'

function hex(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i < 16; i++) {
    s += (b[i]! + 256).toString(16).slice(1)
    if (i === 3 || i === 5 || i === 7 || i === 9) s += '-'
  }
  return s
}

export function uuid4(rnd: (n: number) => Uint8Array): string {
  const b = rnd(16)
  b[6] = (b[6]! & 0x0f) | 0x40
  b[8] = (b[8]! & 0x3f) | 0x80
  return hex(b)
}

export function uuid7(ms: number, rnd: (n: number) => Uint8Array): string {
  const b = rnd(16)
  for (let i = 5; i >= 0; i--) {
    b[i] = ms % 256
    ms = Math.floor(ms / 256)
  }
  b[6] = (b[6]! & 0x0f) | 0x70
  b[8] = (b[8]! & 0x3f) | 0x80
  return hex(b)
}

/** UTF-8 byte length without TextEncoder (old Hermes). */
export function utf8Length(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4
      i++
    } else n += 3
  }
  return n
}

/** 1 s × 2^(n-1), ±25% jitter, at most 5 minutes; Retry-After wins. */
export function backoff(tries: number, retryAfter: number | undefined, random: () => number): number {
  if (retryAfter !== undefined && isFinite(retryAfter) && retryAfter >= 0) return Math.min(retryAfter * 1000, 600000)
  const base = Math.min(1000 * Math.pow(2, Math.max(0, tries - 1)), 300000)
  return Math.round(base * (0.75 + random() * 0.5))
}

/** Plain http only for this phone or the Android emulator's alias for the dev machine: events carry people. A
 *  regex, not URL: React Native's URL has no hostname getter on older versions. */
export const secureHost = (h: string): boolean =>
  /^https:\/\/[^/]/i.test(h) || /^http:\/\/(localhost|127\.\d+\.\d+\.\d+|10\.0\.2\.2|\[::1\])(:\d+)?(\/|$)/i.test(h)

/** A path segment that holds a value rather than a route: 3 or more digits in a row, an `@`, whitespace, or more than 32
 *  characters (as written or decoded). */
const VALUE_SEG = /\d{3}|@|\s/
function valueSeg(x: string): boolean {
  let d = x
  try {
    d = decodeURIComponent(x)
  } catch (e) {
    d = x // a malformed escape: seg() redacts it
  }
  return x.length > 32 || d.length > 32 || VALUE_SEG.test(x) || VALUE_SEG.test(d)
}

/** A screen name as used everywhere (`$screen`, `$tap`'s screen, the replay's page address): no query or fragment
 *  (where deep links carry tokens). In a path ('/…': expo-router, deep links) a segment holding a value (3+ digits in a
 *  row, an `@`, whitespace, over 32 characters) becomes ':id'; a bare name (React Navigation's route name, 'Home
 *  Screen') is the app's own label and keeps its words. Anything that looks like a token or a `key=value` becomes
 *  ':redacted' (scrub.ts seg). Pass route patterns: expo-router's ('/person/[id]') already are. */
export const screenOf = (name: string): string => {
  const base = name.split(/[?#]/)[0]!
  const path = base.startsWith('/') ? base.split('/').map((x) => (valueSeg(x) ? ':id' : x)).join('/') : base
  return seg(path).slice(0, 200)
}

const isFull = (m: CaptureMode): boolean => m === 'full' || m === 'replay'
const LEVELS = ORDER

// Modes, consent choices, the remote config's guards, the time-zone guess, sampling and the kill switch are the web
// SDK's own rules: consent.ts, synced from packages/shared.
export { choiceToMode, parseConfig, stricter, tzRequiresConsent }

/** What the kill switch stops for this SDK: 'all' > 'auto' > 'replay', or null. */
export const killLevel = (cfg: RemoteConfig | null): 'all' | 'auto' | 'replay' | null => killFor(cfg, 'ionblink-react-native', VERSION)

function errInfo(e: unknown): { type: string; message: string; stack?: string } {
  if (e && typeof e === 'object') {
    const o = e as { name?: unknown; message?: unknown; stack?: unknown }
    return {
      type: typeof o.name === 'string' ? o.name : 'Error',
      message: typeof o.message === 'string' ? o.message : String(e),
      stack: typeof o.stack === 'string' ? o.stack : undefined,
    }
  }
  return { type: typeof e, message: String(e) }
}

function cv(a: number[]): number | undefined {
  if (a.length < 3) return undefined
  let sum = 0
  for (const v of a) sum += v
  const mean = sum / a.length
  if (mean <= 0) return undefined
  let sq = 0
  for (const v of a) sq += (v - mean) * (v - mean)
  return Math.round((Math.sqrt(sq / a.length) / mean) * 100) / 100
}

// ---------------------------------------------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------------------------------------------

interface Ident {
  /** anonymous id */
  a: string
  /** session id, its start and its last activity */
  s: string
  st: number
  l: number
  /** person */
  p?: string
  /** seq of the next batch in this session */
  q: number
  /** app version and build last seen (for $app_install / $app_update) */
  v?: string
  b?: string
  /** the anonymous id or a session id was made without a secure random source: never handed out for a server to bind */
  w?: 1
}

interface Item {
  b: MobileBatch
  c: number
  tries: number
  at: number
}

export function createClient(env: Env): IonBlinkClient {
  const now = (): number => env.now()
  let started = false
  let key = ''
  let api = DEFAULT_API
  let o: Options = {}
  let kv: KV | null = null
  let sfx = ''
  let max: CaptureMode = 'full'
  let mode: CaptureMode = 'off'
  let settled = false
  let choice: CaptureMode | undefined
  let early: CaptureMode | undefined
  let cfg: RemoteConfig | null = null
  /** when the config was last asked for, and whether that request is still out */
  let cfgAt = 0
  let cfgBusy = false
  /** the remote config's phone replay knobs (`replay.phone`), read by the recorder at each look */
  let knobs: Required<PhoneReplayConfig> = PHONE_REPLAY
  let killed: 'all' | 'auto' | 'replay' | null = null
  let tzReq = true
  let id: Ident | null = null
  let buf: IbEvent[] = []
  let pend: IbEvent[] = []
  let queue: Item[] = []
  let stopped = false
  let running: Promise<void> | null = null
  let flushTimer: unknown = null
  let retryTimer: unknown = null
  let saveTimer: unknown = null
  let flushMs: number = LIMITS.eventsFlushMs
  let ctxDirty = true
  let ctxBase: ReturnType<Env['context']> | null = null
  let screenName: string | undefined
  let basic: { page: string; view: 0 | 1; names: Record<string, number> } = { page: '', view: 0, names: {} }
  const startedAt = now()
  let coldSent = false
  let fgAt = startedAt
  let bgAt = 0
  let lastSave = 0
  let sdkErrors = 0
  const errSeen: Record<string, number> = {}
  const taps = { n: 0, zero: 0, h100: 0, same: 0, gaps: [] as number[], lx: -1e9, ly: -1e9, lt: 0 }
  const rage = createRage()
  let readyP: Promise<void> = Promise.resolve()
  let weak = false
  // replay (replay.ts): one recorder per recorded session, one sender per app run
  let recorder: Recorder | null = null
  let sender: Sender | null = null
  let replayOff: ReplayOffReason | undefined = env.replay ? 'mode' : 'unsupported'
  let replaySession = ''
  /** the app's pauseReplay(), until resumeReplay() */
  let userPaused = false
  /** replay stopped for one session by the server (quota) or a refusal */
  let replayStopped: { s: string; why: ReplayOffReason } | null = null

  /** Random bytes for ids: a secure source, else (once warned) `env.random`, and the ids made then are marked `w`. */
  const rnd = (n: number): Uint8Array => {
    const a = new Uint8Array(n)
    if (secureRandom(a, env)) return a
    if (!weak && env.warn) env.warn(WEAK)
    weak = true
    for (let i = 0; i < n; i++) a[i] = (env.random() * 256) | 0
    return a
  }
  const fresh = (t: number): Ident => {
    const i: Ident = { a: uuid4(rnd), s: uuid7(t, rnd), st: t, l: t, q: 0 }
    if (weak) i.w = 1
    return i
  }

  const dbg = (...a: unknown[]): void => {
    if (o.debug && env.log) env.log('[ionblink]', ...a)
  }
  const full = (): boolean => settled && isFull(mode)
  const auto = (k: 'lifecycle' | 'taps' | 'errors'): boolean => {
    if (killed === 'all' || killed === 'auto') return false
    const a = o.autocapture
    if (a === false || (a && typeof a === 'object' && a[k] === false)) return false
    const map = { lifecycle: undefined, taps: 'clicks', errors: 'errors' } as const
    const rk = map[k]
    return !(rk && cfg && cfg.auto && cfg.auto[rk] === false)
  }
  const sdk = (): MobileBatch['sdk'] => ({ name: 'ionblink-react-native', v: VERSION })
  const keyOf = (n: string): string => 'ib_' + n + '_' + sfx

  /** An SDK-internal error: counted, the first one sent as $sdk_error; never thrown into the app. */
  function report(where: string, e: unknown): void {
    sdkErrors++
    dbg('error in', where, e)
    if (sdkErrors > 1) return
    try {
      const i = errInfo(e)
      capture('$sdk_error', { where, type: i.type, message: scrub(i.message).slice(0, 300), n: 1 }, now(), false)
    } catch (x) {
      dbg('report failed', x) // nothing more can be done without risking the app
    }
  }

  function guard<A extends unknown[], R>(where: string, fn: (...a: A) => R): (...a: A) => R | undefined {
    return (...a: A) => {
      try {
        return fn(...a)
      } catch (e) {
        report(where, e)
        return undefined
      }
    }
  }

  async function read<T>(k: string): Promise<T | null> {
    if (!kv) return null
    try {
      const s = await kv.getItem(keyOf(k))
      return s ? (JSON.parse(s) as T) : null
    } catch (e) {
      report('storage.read', e)
      return null
    }
  }

  function write(k: string, v: unknown): void {
    if (!kv) return
    kv.setItem(keyOf(k), JSON.stringify(v)).then(undefined, (e: unknown) => report('storage.write', e))
  }

  function remove(k: string): void {
    if (!kv) return
    kv.removeItem(keyOf(k)).then(undefined, (e: unknown) => report('storage.remove', e))
  }

  /** The region asks for consent: the server's answer replaces the time zone guess, except through a first-party proxy
   *  (any apiHost), where the server sees the proxy's country: there the guess stays a floor (consent.ts regionAsks). */
  const asks = (): boolean => regionAsks(cfg ? cfg.region_requires_consent : undefined, tzReq, api !== DEFAULT_API)

  const resolve = (): CaptureMode => {
    if (killed === 'all') return 'off'
    return choice ? (rank(choice) <= rank(max) ? choice : max) : o.requireConsent || asks() ? (rank(max) < 1 ? max : 'basic') : max
  }

  // -------------------------------------------------------------------------------------------------------------
  // Replay
  // -------------------------------------------------------------------------------------------------------------

  /** The native module knows `off` (info().v 2, from 0.1.4). An older binary under newer JS (an over-the-air update
   *  onto a build with 0.1.2 or 0.1.3's native code) reads `off` as `text`, so it gets `inputs`, as those versions did. */
  let nativeOff: boolean | undefined
  const offOk = (): boolean => {
    if (nativeOff === undefined) {
      nativeOff = false
      try {
        const i = env.replay && env.replay.info ? env.replay.info() : null
        nativeOff = !!i && typeof i.v === 'number' && i.v >= 2
      } catch (e) {
        report('replay.info', e)
      }
    }
    return nativeOff
  }

  /** The app's own level raised by the site's; without one, the site's level, and `text` until it's known. At `off`
   *  the native side hides only secrets (password, one-time-code and card fields, text that reads as a key or a card
   *  number) and marked views. */
  const replayMask = (): MaskLevel => {
    const own = o.replay && typeof o.replay === 'object' && LEVELS.indexOf(o.replay.mask as MaskLevel) >= 0 ? (o.replay.mask as MaskLevel) : undefined
    const l = levelOf(own, cfg ? cfg.replay.mask : undefined, 'text')
    return l === 'off' && !offOk() ? 'inputs' : l
  }

  /** Why this session isn't recorded, or undefined when it is. Fails closed: no config, no replay. */
  function replayWhy(): ReplayOffReason | undefined {
    if (!env.replay) return 'unsupported'
    if (o.replay === false || mode !== 'replay' || !full() || !id) return 'mode'
    if (killed) return 'killed'
    if (!cfg) return 'no_config'
    if (cfg.replay.on === false) return 'remote_off'
    if (!sampledIn(id.s, cfg.replay.sample)) return 'sampled_out'
    if (replayStopped && replayStopped.s === id.s) return replayStopped.why
    return undefined
  }

  /** Unsent replay is dropped, not sent, when consent or the mode ended it, the kill switch stopped it, or the server
   *  turned it off (`replay: 'off'`, in the config or an answer). */
  const dropFor = (why: ReplayOffReason): boolean => why === 'mode' || why === 'killed' || why === 'remote_off'

  /** Starts, restarts (a new session gets a new recording) or stops the recorder to match replayWhy(). */
  function replaySync(): void {
    const why = replayWhy()
    if (why !== replayOff) ctxDirty = true
    replayOff = why
    if (why === undefined) {
      if (recorder && replaySession === id!.s) return
      if (recorder) stopReplay(false, 'session')
      startReplay()
    } else if (recorder) stopReplay(dropFor(why), why)
    else if (dropFor(why) && sender) sender.clear()
  }

  function startReplay(): void {
    if (!id || !env.replay) return
    if (!sender)
      sender = createSender({
        url: (q) => api + '/v1/batch?k=' + encodeURIComponent(key) + '&lane=replay&s=' + q.s + '&w=' + q.w + '&q=' + q.q + '&b=' + q.b,
        fetch: (u, init) => env.fetch(u, init),
        now,
        uuid: () => uuid7(now(), rnd),
        setTimeout: (fn, ms) => env.setTimeout(guard('replay.timer', fn), ms),
        clearTimeout: (h) => env.clearTimeout(h),
        random: env.random,
        sdk: sdk(),
        off: (r) => {
          if (id) replayStopped = { s: id.s, why: r === 'remote_off' ? 'remote_off' : 'killed' }
          replaySync()
        },
        log: env.log,
      })
    replaySession = id.s
    const mask = replayMask()
    recorder = createRecorder({
      native: env.replay,
      now,
      setTimeout: (fn, ms) => env.setTimeout(guard('replay.look', fn), ms),
      clearTimeout: (h) => env.clearTimeout(h),
      mask,
      platform: env.platform || 'unknown',
      screen: () => screenName,
      emit: (e) => {
        if (id && sender) sender.add(e, id.p ? { anon: id.a, session: id.s, person: id.p } : { anon: id.a, session: id.s })
      },
      report,
      debug: o.debug,
      log: env.log,
      knobs: () => knobs,
    })
    recorder.start()
    if (bgAt || userPaused) recorder.pause()
    dbg('replay on, mask', mask)
    capture('$replay', { state: 'started' }, now(), false)
  }

  function stopReplay(drop: boolean, why: string): void {
    const r = recorder
    recorder = null
    if (r) {
      r.stop()
      dbg('replay off', why, r.stats())
      if (full()) capture('$replay', { state: 'stopped', reason: why }, now(), false)
    }
    if (sender) {
      if (drop) sender.clear()
      else void sender.flush()
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Identity and sessions
  // -------------------------------------------------------------------------------------------------------------

  function newSession(t: number): void {
    if (!id) return
    id.s = uuid7(t, rnd)
    if (weak) id.w = 1
    id.st = t
    id.l = t
    id.q = 0
    ctxDirty = true
    replaySync()
  }

  function saveId(force = false): void {
    if (!id || !full()) return
    const t = now()
    if (!force && t - lastSave < 5000) return
    lastSave = t
    write('id', id)
  }

  /** Activity: rotates the session after 30 idle minutes or 24 hours (the batch so far goes under the old one). */
  function touch(t: number): void {
    if (!id) return
    if (t - id.l >= IDLE_MS || t - id.st >= MAX_MS) {
      cut()
      newSession(t)
    }
    if (t > id.l) id.l = t
    saveId()
  }

  // -------------------------------------------------------------------------------------------------------------
  // Capture and batching
  // -------------------------------------------------------------------------------------------------------------

  function count(e: string): void {
    if (!/^\$(screen|set|consent|sdk_error|app_background)$/.test(e)) basic.names[e] = (basic.names[e] || 0) + 1
  }

  /** Every event goes through here. `active` events are user activity (they extend or start a session). */
  function capture(e: string, p: unknown, t: number = now(), active = true): void {
    const ev = (p === undefined ? { t, e } : { t, e, p }) as IbEvent
    if (!settled || mode === 'basic') {
      if (settled) count(e)
      // memory only: sent if the config or a consent on this run allows `full` (an explicit `basic` keeps nothing)
      if ((!settled || !choice) && pend.length < PEND_MAX) pend.push(ev)
      return
    }
    if (!isFull(mode) || !id) return
    if (active) touch(t)
    buf.push(ev)
    if (buf.length >= 20) {
      cut()
      void pump()
    } else arm()
  }

  function arm(): void {
    if (flushTimer || !buf.length) return
    flushTimer = env.setTimeout(
      guard('flush.timer', () => {
        flushTimer = null
        cut()
        void pump()
      }),
      flushMs,
    )
  }

  function automation(): MobileAutomation | undefined {
    const a: MobileAutomation = { ...env.automation() }
    if (taps.n) {
      a.taps = { n: taps.n, zero_hold: taps.zero, hold_100ms: taps.h100, same_spot: taps.same }
      if (taps.n >= 8) {
        const g = cv(taps.gaps)
        if (g !== undefined) a.taps.gap_cv = g
      }
      taps.n = taps.zero = taps.h100 = taps.same = 0
      taps.gaps = []
    }
    return a.emulator || a.testing || a.taps ? a : undefined
  }

  function context(): MobileContext {
    if (!ctxBase) ctxBase = env.context()
    const c: MobileContext = {
      ...ctxBase,
      mode: mode,
      consent: { analytics: isFull(mode), replay: mode === 'replay' },
      replay: replayOff ? { on: false, off_reason: replayOff } : { on: true },
    }
    const a = automation()
    if (a) c.automation = a
    return c
  }

  function envelope(events: IbEvent[]): MobileBatch {
    const b: MobileBatch = {
      v: 1, batch: uuid7(now(), rnd), sent_at: 0, sdk: sdk(), anon: id!.a, session: id!.s, seq: id!.q++, mode: mode === 'replay' ? 'replay' : 'full', events,
    }
    if (id!.p) b.person = id!.p
    return b
  }

  /** Turns the buffer into batches (≤ 200 events each) on the send queue. */
  function cut(): void {
    if (flushTimer) {
      env.clearTimeout(flushTimer)
      flushTimer = null
    }
    if (!buf.length || !id) return
    while (buf.length) {
      const b = envelope(buf.splice(0, LIMITS.maxEvents))
      if (ctxDirty || taps.n) {
        b.context = context()
        ctxDirty = false
      }
      queue.push({ b, c: now(), tries: 0, at: 0 })
    }
    if (queue.length > QUEUE_MAX) queue.splice(0, queue.length - QUEUE_MAX) // the oldest go first
    saveId(true) // the next seq, so a launch after a kill or crash never repeats one in this session
    saveQueue()
  }

  function saveQueue(now_ = false): void {
    if (!kv || !full()) return
    if (saveTimer) env.clearTimeout(saveTimer)
    saveTimer = null
    const doSave = (): void => {
      saveTimer = null
      if (full()) write('q', queue.map((i) => ({ b: i.b, c: i.c })))
    }
    if (now_) doSave()
    else saveTimer = env.setTimeout(guard('queue.save', doSave), 500)
  }

  /** Splits a batch in two (over 60 KB, or a 413); the second half gets a new batch id and seq. */
  function split(it: Item): boolean {
    const ev = it.b.events
    if (ev.length < 2) return false
    const mid = ev.length >> 1
    const rest: MobileBatch = { ...it.b, batch: uuid7(now(), rnd), seq: id && id.s === it.b.session ? id.q++ : it.b.seq, events: ev.slice(mid) }
    delete rest.context
    it.b = { ...it.b, events: ev.slice(0, mid) }
    queue.splice(queue.indexOf(it) + 1, 0, { b: rest, c: it.c, tries: 0, at: 0 })
    if (id && id.s === it.b.session) saveId(true) // the seq the second half took
    return true
  }

  async function send1(it: Item): Promise<void> {
    const json = JSON.stringify({ ...it.b, sent_at: now() })
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-IonBlink-Key': key }
    let body: string | Uint8Array = json
    let size = utf8Length(json)
    if (env.gzip && size > 1024) {
      try {
        body = await env.gzip(json)
        size = body.byteLength
        headers['Content-Encoding'] = 'gzip'
      } catch (e) {
        dbg('gzip failed, sending plain', e) // a runtime with a broken CompressionStream: plain JSON is accepted
        body = json
      }
    }
    if (queue.indexOf(it) < 0) return // purged (consent withdrawn, 401) while compressing
    if (size > LIMITS.maxBody && split(it)) return
    let status = 0
    let retryAfter: number | undefined
    let answer: BatchAnswer | undefined
    try {
      const r = await env.fetch(api + '/v1/batch', { method: 'POST', headers, body })
      status = r.status
      const ra = r.headers.get('retry-after')
      if (ra) retryAfter = parseFloat(ra)
      if (status >= 200 && status < 300) {
        const txt = await r.text()
        try {
          answer = txt ? (JSON.parse(txt) as BatchAnswer) : undefined
        } catch (e) {
          dbg('answer is not JSON', e) // any 2xx is accepted; the body is optional
        }
      }
    } catch (e) {
      dbg('network', e) // offline: retried with backoff, kept on disk
      status = 0
    }
    const i = queue.indexOf(it)
    if (i < 0) return
    if (status >= 200 && status < 300) {
      queue.splice(i, 1)
      if (answer && typeof answer.flush_s === 'number' && isFinite(answer.flush_s)) flushMs = Math.min(60, Math.max(2, answer.flush_s)) * 1000
      if (answer && answer.replay === 'off' && recorder && id && it.b.session === id.s) {
        replayStopped = { s: id.s, why: 'remote_off' } // the site's quota or switch: no more replay this session
        replaySync()
      }
    } else if (status === 413) {
      if (!split(it)) queue.splice(i, 1)
    } else if (status === 401 || status === 403) {
      stopped = true // bad key, app not allowed, site off: stop for this run and keep nothing
      queue = []
      dbg(status, 'stopped: check the key')
    } else if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      queue.splice(i, 1)
      dbg(status, 'batch dropped')
    } else {
      it.tries++
      it.at = now() + backoff(it.tries, retryAfter, env.random)
    }
    // in the background, at once: Android pauses JS timers there and iOS suspends the app, so a debounced save might
    // never run, and the next launch would send a delivered batch again
    saveQueue(bgAt !== 0)
  }

  async function drain(): Promise<void> {
    for (;;) {
      if (stopped || !queue.length) return
      const it = queue[0]!
      const wait = it.at - now()
      if (wait > 0) {
        if (!retryTimer)
          retryTimer = env.setTimeout(
            guard('retry', () => {
              retryTimer = null
              void pump()
            }),
            wait,
          )
        return
      }
      await send1(it)
    }
  }

  /** One delivery round, in order, one request at a time. Never rejects. */
  function pump(): Promise<void> {
    if (!running)
      running = drain().then(
        () => {
          running = null
        },
        (e: unknown) => {
          running = null
          report('send', e)
        },
      )
    return running
  }

  // -------------------------------------------------------------------------------------------------------------
  // Modes
  // -------------------------------------------------------------------------------------------------------------

  async function startFull(): Promise<void> {
    const t = now()
    const stored = await read<Ident>('id')
    const app = (ctxBase || (ctxBase = env.context())).app
    if (stored && typeof stored.a === 'string' && typeof stored.s === 'string') {
      id = stored
      if (typeof id.q !== 'number') id.q = 0
      if (t - id.l >= IDLE_MS || t - id.st >= MAX_MS) newSession(t)
    } else {
      id = fresh(t)
    }
    ctxDirty = true
    const lc = auto('lifecycle')
    if (kv && lc) {
      if (!stored) capture('$app_install', {}, startedAt, false)
      else if ((app.version && stored.v !== app.version) || (app.build && stored.b !== app.build))
        capture('$app_update', { from_version: stored.v, from_build: stored.b }, startedAt, false)
    }
    id.v = app.version
    id.b = app.build
    if (lc && !coldSent) {
      coldSent = true
      capture('$app_open', { cold: true }, startedAt, false)
    }
    const q = await read<{ b: MobileBatch; c: number }[]>('q')
    if (Array.isArray(q)) {
      const old = q.filter((r) => r && r.b && Array.isArray(r.b.events) && now() - r.c < QUEUE_AGE_MS)
      queue = old.map((r) => ({ b: r.b, c: r.c, tries: 0, at: 0 })).concat(queue)
    }
    saveId(true)
  }

  /** consent lowered: purge, delete storage, and send one last $consent so the server can act on the withdrawal. */
  function stopFull(next: CaptureMode): void {
    if (flushTimer) env.clearTimeout(flushTimer)
    if (saveTimer) env.clearTimeout(saveTimer)
    flushTimer = saveTimer = null
    if (id) {
      const b = envelope([{ t: now(), e: '$consent', p: { mode: next, analytics: false, replay: false, source: 'manual' } }])
      b.sent_at = now()
      env
        .fetch(api + '/v1/batch', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-IonBlink-Key': key }, body: JSON.stringify(b) })
        .then(undefined, (e: unknown) => dbg('withdrawal not sent', e))
    }
    buf = []
    queue = []
    pend = []
    id = null
    stopReplay(true, 'consent')
    remove('id')
    remove('q')
  }

  async function enter(next: CaptureMode, withdrawal: boolean): Promise<void> {
    const wasFull = full()
    const wasSettled = settled
    mode = next
    settled = true
    dbg('mode', next)
    if (wasFull && !isFull(next) && withdrawal) stopFull(next)
    else if (wasFull && !isFull(next)) {
      buf = []
      queue = []
      id = null
    }
    if (isFull(next) && !wasFull) {
      settled = false // events keep landing in `pend` until identity is loaded
      await startFull()
      settled = true
      const held = pend.filter((e) => now() - e.t < PEND_MS)
      pend = []
      for (const e of held) {
        if (e.e === '$set' && e.p && typeof (e.p as Person).id === 'string') id!.p = String((e.p as Person).id).slice(0, 200)
        capture(e.e, e.p, e.t, e.e !== '$app_background')
      }
      replaySync() // before the first batch is cut, so its context says whether replay is on
      cut()
      void pump()
    }
    if (next === 'basic' && (!wasSettled || wasFull)) {
      basic = { page: screenName || '', view: 1, names: {} }
      for (const e of pend) count(e.e)
    }
    replaySync()
  }

  function settle(): Promise<void> {
    killed = killLevel(cfg)
    const next = resolve()
    if (settled && next === mode) {
      replaySync() // the config may have turned replay on or off
      return Promise.resolve()
    }
    return enter(next, false)
  }

  /** GET /v1/config. The first one settles the mode (or its 3 s timeout does, from the time zone); a later one (back
   *  in the foreground once the config is older than its `ttl_s`) applies what changed, the kill switch and replay on
   *  or off among it, and keeps the config it has when it fails. */
  function fetchConfig(first: boolean): void {
    if (cfgBusy) return
    cfgBusy = true
    cfgAt = now()
    let done = !first
    const timer = first
      ? env.setTimeout(
          guard('config.timeout', () => {
            if (done) return
            done = true
            dbg('config timeout: deciding from the time zone')
            void settle()
          }),
          CONFIG_TIMEOUT_MS,
        )
      : null
    env
      .fetch(api + '/v1/config/' + encodeURIComponent(key), { method: 'GET', headers: {} })
      .then((r) => (r.status >= 200 && r.status < 300 ? r.text() : ''))
      .then(
        (txt) => {
          cfgBusy = false
          if (timer) env.clearTimeout(timer)
          let c: RemoteConfig | null = null
          try {
            const j: unknown = txt ? JSON.parse(txt) : null
            c = parseConfig(j)
            if (c) knobs = phoneKnobs(j)
          } catch (e) {
            dbg('config is not JSON', e) // defaults: the time zone guess decides, nothing is loosened
          }
          if (c) {
            cfg = c
            if (c.flush_s) flushMs = Math.max(2, c.flush_s) * 1000
          }
          if (!done || c) {
            done = true
            void settle()
          }
        },
        (e: unknown) => {
          cfgBusy = false
          if (timer) env.clearTimeout(timer)
          dbg('config unreachable', e)
          if (!done) {
            done = true
            void settle()
          }
        },
      )
  }

  // -------------------------------------------------------------------------------------------------------------
  // Basic mode
  // -------------------------------------------------------------------------------------------------------------

  function sendBasic(): void {
    if (!settled || mode !== 'basic') return
    const names = basic.names
    if (!basic.view && !Object.keys(names).length) return
    const b: BasicBeacon = { v: 1, lane: 'basic', sdk: sdk(), page: basic.page || '(app)', view: basic.view }
    if (Object.keys(names).length) b.names = names
    if (sdkErrors) b.err = sdkErrors
    basic = { page: basic.page, view: 0, names: {} }
    env
      .fetch(api + '/v1/batch?k=' + encodeURIComponent(key) + '&lane=basic', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(b),
      })
      .then(undefined, (e: unknown) => dbg('basic beacon not sent', e))
  }

  // -------------------------------------------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------------------------------------------

  const client: IonBlinkClient = {
    init(k, opts) {
      guard('init', () => {
        if (started) {
          if (k !== key) dbg('second key ignored')
          return
        }
        // only a site key: anything in an app bundle is public, and a secret key would also go in the config URL
        if (typeof k !== 'string' || k.indexOf('ib_pk_') !== 0) {
          const secret = typeof k === 'string' && /^\s*ib_[sa]k_/.test(k)
          if (env.log) env.log(secret ? '[ionblink] that is a secret key, and anything in an app is public: revoke it in the IonBlink app and pass the site key (ib_pk_…). Nothing was sent.' : '[ionblink] init needs a site key (ib_pk_…)')
          return
        }
        const opt: Options = opts && typeof opts === 'object' ? opts : {}
        const host = (typeof opt.apiHost === 'string' && opt.apiHost ? opt.apiHost : DEFAULT_API).replace(/\/+$/, '')
        if (!secureHost(host)) {
          if (env.log) env.log('[ionblink] apiHost must be an https URL (http only for localhost and 10.0.2.2). Nothing was sent.')
          return
        }
        started = true
        key = k
        o = opt
        api = host
        kv = o.storage || null
        sfx = fnv1a(k).toString(36)
        max = o.mode === 'off' || o.mode === 'basic' || o.mode === 'full' ? o.mode : 'replay'
        readyP = (async () => {
          const c = await read<{ m: CaptureMode; t: number }>('c') // the choice itself is strictly necessary storage
          if (c && isMode(c.m) && typeof c.t === 'number' && now() - c.t < CHOICE_MS) choice = c.m
          if (early) {
            choice = early
            write('c', { m: early, t: now() })
          }
          try {
            tzReq = tzRequiresConsent(env.timezone())
          } catch (e) {
            report('timezone', e)
          }
          fetchConfig(true)
          // with a choice or requireConsent the region doesn't matter: start now (the kill switch comes with config)
          if (choice || o.requireConsent) await settle()
        })().then(undefined, (e: unknown) => report('init.async', e))
        if (env.start) env.start(client)
      })()
      return client
    },
    event: guard('event', (name: string, props?: Props) => {
      if (!validName(name)) return dbg('bad event name', name)
      let p = cleanProps(props, true)
      if (o.beforeSend) {
        try {
          const r = o.beforeSend({ name, props: p || {} })
          if (r === null) return
          if (r && validName(r.name)) {
            name = r.name
            p = cleanProps(r.props, true)
          }
        } catch (e) {
          report('beforeSend', e) // a throwing hook keeps the event
        }
      }
      capture(name, p)
    }),
    set: guard('set', (person: Person) => {
      if (!person || typeof person !== 'object') return
      const pid = typeof person.id === 'string' && person.id ? person.id.slice(0, 200) : undefined
      if (full() && id && pid && id.p && pid !== id.p) client.reset() // a session never holds two people
      const traits = cleanProps(person, false) || {}
      if (full() && id && pid) {
        id.p = pid
        saveId(true)
      }
      capture('$set', traits)
      if (full()) {
        cut() // set flushes at once: the name shows in People within seconds
        void pump()
      }
    }),
    identify(uid, traits) {
      client.set({ ...(traits && typeof traits === 'object' ? traits : {}), id: uid })
    },
    screen: guard('screen', (raw: string) => {
      if (typeof raw !== 'string' || !raw) return
      const name = screenOf(raw)
      if (!name || name === screenName) return
      const from = screenName
      screenName = name
      if (settled && mode === 'basic') {
        // the first screen takes what was counted since launch; later ones close the previous screen's beacon
        if (basic.page) {
          sendBasic()
          basic = { page: screenName, view: 1, names: {} }
        } else basic.page = screenName
      }
      capture('$screen', from ? { name: screenName, from } : { name: screenName })
      if (recorder) recorder.screen(screenName)
    }),
    reset: guard('reset', () => {
      if (!full() || !id) return
      cut() // what is queued goes under the old identity
      void pump()
      const t = now()
      id = { ...fresh(t), v: id.v, b: id.b }
      ctxDirty = true
      saveId(true)
      replaySync() // the new session gets its own recording
    }),
    consent: guard('consent', (c: ConsentChoice) => {
      const m = choiceToMode(c)
      if (!m) return dbg('bad consent', c)
      if (!started) {
        early = m
        return
      }
      void readyP.then(
        guard('consent.apply', () => {
          choice = m
          write('c', { m, t: now() })
          const next = resolve()
          const before = mode
          void enter(next, true).then(
            guard('consent.after', () => {
              if (isFull(next) && (!isFull(before) || next !== before)) capture('$consent', { mode: next, analytics: true, replay: next === 'replay', source: 'manual' })
            }),
          )
        }),
      )
    }),
    flush() {
      return Promise.resolve(
        guard('flush', () => {
          if (!full()) return
          cut()
          return pump()
        })(),
      )
    },
    ready() {
      return readyP
    },
    ids() {
      return full() && id && !id.w ? (id.p ? { anon: id.a, session: id.s, person: id.p } : { anon: id.a, session: id.s }) : undefined
    },
    headers() {
      const i = full() && id && !id.w && id
      const h: Record<string, string> = i ? { 'x-ionblink-anon': i.a, 'x-ionblink-session': i.s } : {}
      return h
    },
    state() {
      const m = settled ? mode : 'off'
      if (replayOff || !recorder) return { mode: m, replay: { on: false, off_reason: replayOff || 'mode' } }
      return { mode: m, replay: { on: true, mask: replayMask(), stats: recorder.stats() } }
    },
    pauseReplay: guard('pauseReplay', () => {
      userPaused = true
      if (recorder) recorder.pause()
    }),
    resumeReplay: guard('resumeReplay', () => {
      if (!userPaused) return
      userPaused = false
      if (recorder && !bgAt) recorder.resume()
    }),
    touch: guard('touch', (phase: 'start' | 'move' | 'end' | 'cancel', x: number, y: number, t: number) => {
      if (recorder) recorder.touch(phase, x, y, t)
    }),
    tap: guard('tap', (x: number, y: number, downAt: number, upAt: number) => {
      if (!auto('taps')) return
      const rx = Math.round(x)
      const ry = Math.round(y)
      if (full()) {
        const hold = upAt - downAt
        taps.n++
        if (hold === 0) taps.zero++
        if (Math.abs(hold - 100) <= 5) taps.h100++
        if (Math.abs(x - taps.lx) <= 4 && Math.abs(y - taps.ly) <= 4) taps.same++
        if (taps.lt && upAt - taps.lt < 5000) taps.gaps.push(upAt - taps.lt)
        taps.lx = x
        taps.ly = y
        taps.lt = upAt
      }
      const t = now()
      capture('$tap', screenName ? { x: rx, y: ry, screen: screenName } : { x: rx, y: ry }, t)
      const n = rage(upAt, x, y)
      if (n) capture('$rage_tap', screenName ? { n, x: rx, y: ry, screen: screenName } : { n, x: rx, y: ry }, t)
    }),
    appState: guard('appState', (s: string) => {
      const t = now()
      if (s === 'background') {
        if (bgAt) return
        bgAt = t
        if (full()) {
          if (auto('lifecycle')) capture('$app_background', { fg_ms: Math.max(0, t - fgAt) }, t, false)
          cut()
          saveId(true)
          saveQueue(true)
          void pump()
          if (recorder) recorder.pause()
          if (sender) void sender.flush() // replay isn't kept on disk: send it while the app may still run
        } else sendBasic()
      } else if (s === 'active') {
        if (!bgAt) return
        const away = t - bgAt
        bgAt = 0
        fgAt = t
        if (full() && auto('lifecycle')) capture('$app_open', { cold: false }, t) // a session idle 30 min rotates here
        if (recorder && !userPaused) recorder.resume()
        if (settled && mode === 'basic' && away >= IDLE_MS) basic.view = 1
        // the site may have changed its config meanwhile (the kill switch, replay on or off): ask again once it's stale
        if (started && !stopped && t - cfgAt >= (cfg && cfg.ttl_s ? cfg.ttl_s : CONFIG_TTL_S) * 1000) fetchConfig(false)
      }
    }),
    error: guard('error', (e: unknown, fatal?: boolean) => {
      if (!auto('errors')) return
      const i = errInfo(e)
      const k = i.type + ':' + i.message
      const n = (errSeen[k] = (errSeen[k] || 0) + 1)
      if (n & (n - 1)) return // the same error again: sent at 1, 2, 4, 8… with its count
      const p: Record<string, unknown> = { kind: 'js', type: i.type.slice(0, 100), message: scrub(i.message).slice(0, 1024) }
      if (i.stack) p.stack = scrub(i.stack).slice(0, 2048)
      if (n > 1) p.n = n
      if (fatal) p.fatal = true
      capture('$error', p)
      if (fatal && full()) {
        cut()
        saveQueue(true)
        void pump()
      }
    }),
  }
  return client
}
