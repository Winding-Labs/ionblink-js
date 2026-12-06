// GENERATED from packages/shared/src/protocol.ts by `bun run sync`. Edit that file, not this copy.
/**
 * IonBlink wire protocol, version 1.
 *
 * The single source of truth for what the IonBlink SDKs send (`ionblink-js`, `ionblink-react-native`, and the server
 * lane of `ionblink-node`) and what IonBlink's ingest (`api.ionblink.com`) accepts. PROTOCOL.md explains it in prose;
 * this file is the contract. It lives in packages/shared and is copied into each SDK by `bun run sync` (CI fails on
 * drift). IonBlink's API keeps its own copy and its CI checks it against this file, PROTOCOL_VERSION included.
 *
 * Routes (host = `https://api.ionblink.com`, or a first-party proxy path such as `/ib`):
 *
 *   POST {host}/v1/batch?k=<key>&lane=events[&z=gzip]
 *        web, events lane. Content-Type: text/plain (CORS-simple: no preflight, works during pagehide).
 *        Body: JSON `WebBatch`, gzipped when `z=gzip`.
 *   POST {host}/v1/batch?k=<key>&lane=replay&z=gzip&s=<session>&w=<window>&q=<seq>&b=<batch>
 *        web and mobile, replay lane. Body: gzip JSON `ReplayChunk`. The ids repeat in the query so ingest can route
 *        the bytes without gunzipping them. `z` is absent if the runtime has no CompressionStream (React Native
 *        usually: its frames are JPEG or WebP already, so gzip would gain little).
 *   POST {host}/v1/batch?k=<key>&lane=basic
 *        `basic` capture mode (web and mobile): JSON `BasicBeacon`, never gzipped, no ids of any kind.
 *   POST {host}/v1/batch   X-IonBlink-Key: <key>   Content-Type: application/json   [Content-Encoding: gzip]
 *        mobile (React Native / Expo): JSON `MobileBatch`.
 *   POST {host}/v1/batch   Authorization: Bearer <secret key>   Content-Type: application/json   [Content-Encoding: gzip]
 *        server (`ionblink-node`): JSON `ServerBatch`, one person per request. The secret key (`ib_sk_…`) belongs
 *        to one site and never ships to a browser; ingest refuses it from one. No CORS on this route.
 *   GET  {host}/v1/config/<key>
 *        `RemoteConfig`. Cacheable for `ttl_s` (default 300).
 *
 * Answers: any 2xx = accepted (ingest answers 202 with an optional `BatchAnswer` JSON body). 400 = drop the batch.
 * 401/403 = stop sending for this page load (bad key, origin not allowed, site off). 413 = split in half and retry.
 * 429 and 5xx = retry with backoff, honouring `Retry-After` (seconds). Network errors = retry; offline batches are kept.
 *
 * Headers: requests through a first-party proxy carry the browser's Origin as `x-ib-origin` (the proxy sets it; the
 * web SDK also sets it itself on same-origin fetches). The key may also arrive as `X-IonBlink-Key` and the encoding
 * as `Content-Encoding: gzip`; ingest reads either. `text/plain` and `application/json` bodies are parsed the same.
 *
 * Times are client milliseconds since the epoch. Ingest corrects clock skew with `receive_time - sent_at`.
 */

export const PROTOCOL_VERSION = 1

/** Limits both SDKs respect and ingest may enforce. */
export const LIMITS = {
  /** Events per batch. */
  maxEvents: 200,
  /** Request body cap, bytes as sent (gzipped when `z=gzip`): one Cloudflare Queues operation tier.
   *  The SDK splits a bigger batch in half before sending; only a single item it can't split goes alone. On the
   *  replay lane that is a big rrweb full snapshot: ingest takes it up to 2 MB as sent (past 120 KB it writes the body
   *  to R2 itself and queues only a pointer). One event can't get near this cap (props are cut to 8 KB). A body past
   *  ingest's caps is answered 413, and an item that can't be split is then dropped (counted). */
  maxBody: 60 * 1024,
  /** Default cadences. The server stretches them with `flush_s`; batches always coalesce events. */
  eventsFlushMs: 5000,
  replayFlushMs: 10000,
  /** Event name length. */
  maxName: 64,
  /** String property values are cut to this many characters. */
  maxString: 1024,
  /** Properties per event (extras are dropped by the SDK). */
  maxProps: 50,
  /** `Sig.acts` length. */
  maxActs: 200,
} as const

/** Capture modes. `off`: nothing. `basic`: one aggregate beacon per page or screen, no ids, no
 *  storage, nothing read from the device. `full`: events, identity, autocapture, agent signals. `replay`: full plus
 *  session replay. Default before consent in the EEA, UK, Switzerland and Quebec is `basic`. */
export type CaptureMode = 'off' | 'basic' | 'full' | 'replay'

/** Masking levels, one vocabulary on every platform, least to most strict. `off`: nothing is masked but the
 *  never-captured fields, PII patterns and elements the page marks (`ib-mask`, `ib-block`); on phones text inputs stay
 *  covered too. `inputs`: also every input value (the web default before the site's setting is known). `controls`: also
 *  all text except the labels of interactive controls. `text`: all text and all images (the phone default before the
 *  site's setting is known). Password, card, one-time-code, email and phone fields are never captured at any level, not
 *  even their length. */
export type MaskLevel = 'off' | 'inputs' | 'controls' | 'text'

export type Lane = 'events' | 'replay' | 'basic' | 'server'

export type Json = string | number | boolean | null | Json[] | { [k: string]: Json }
export type Props = Record<string, Json | undefined>

export interface SdkInfo {
  name: 'ionblink-web' | 'ionblink-react-native' | 'ionblink-node'
  /** SDK version (semver). */
  v: string
  /** Web only: how the SDK was installed. */
  dist?: 'cdn' | 'npm'
}

// ---------------------------------------------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------------------------------------------

interface Envelope {
  v: 1
  /** UUIDv7. The idempotency key: a retried batch keeps it, ingest drops a batch id it has already taken. */
  batch: string
  /** Client clock (ms) at this send attempt. */
  sent_at: number
  sdk: SdkInfo
  /** Anonymous id: UUIDv4 in first-party storage (localStorage / app storage). New on reset(). */
  anon: string
  /** The `id` given to identify()/set(), from that call until reset(). */
  person?: string
  /** UUIDv7. New after 30 minutes without activity, after 24 hours, and on reset(). */
  session: string
  /** Per (session, window, lane), from 0, +1 per batch. A gap means a batch is in flight or lost. */
  seq: number
  /** Capture mode when the batch was built (`full` or `replay`; `basic` uses `BasicBeacon`). */
  mode: 'full' | 'replay'
}

/** Web, events lane. */
export interface WebBatch extends Envelope {
  lane: 'events'
  sdk: SdkInfo & { name: 'ionblink-web' }
  /** UUIDv7 per browser tab (sessionStorage). */
  window: string
  /** On the first batch of each page view and whenever a field changes. */
  context?: WebContext
  events: Event[]
  /** The SDK's own cost on this page so far. */
  perf?: WebPerf
  /** The page was hidden when this batch was cut: the hide's own batch (`visibilitychange` to hidden), and anything
   *  captured while it stays hidden. Absent while visible. Phones often hide a tab and never fire `pagehide`, so the
   *  server can end a session hidden for a while; a later batch from the same tab without it means the visitor is
   *  back. Since 0.1.4. */
  hidden?: true
}

/** Replay lane: rrweb events, gzipped once as a whole body when the runtime can. The web sends rrweb's own events. React
 *  Native sends masked screenshots in rrweb's shape (`MobileReplayMark`): a Meta event with the screen's size in
 *  points, a custom `ib.mobile` event, a full snapshot whose document is one `<img>` of the screen (a `data:` JPEG or
 *  WebP, masked on the phone), then each new frame as a mutation of that `<img>`'s `src`, and touches as rrweb's
 *  TouchStart/TouchEnd (MouseInteraction 7 and 9) and TouchMove (source 6), so any rrweb 2.x player plays it. */
export interface ReplayChunk extends Envelope {
  lane: 'replay'
  sdk: SdkInfo & { name: 'ionblink-web' | 'ionblink-react-native' }
  /** Web: UUIDv7 per browser tab. React Native: UUIDv7 per app launch. */
  window: string
  mode: 'replay'
  replay: RrwebEvent[]
}

/** Query string of a replay-lane request; mirrors fields of the `ReplayChunk` body. */
export interface ReplayQuery {
  k: string
  lane: 'replay'
  z?: 'gzip'
  /** session */
  s: string
  /** window */
  w: string
  /** seq */
  q: string
  /** batch */
  b: string
}

/** React Native / Expo. Sent with `X-IonBlink-Key` and `Content-Type: application/json`. */
export interface MobileBatch extends Envelope {
  lane?: 'events'
  sdk: SdkInfo & { name: 'ionblink-react-native' }
  context?: MobileContext
  events: Event[]
}

/** Server (`ionblink-node`). Sent with `Authorization: Bearer ib_sk_…` and `Content-Type: application/json`. One
 *  person per request: `person` (your user id), and/or the browser's or app's `anon` and `session` (from `ids()`, or
 *  the `x-ionblink-anon` and `x-ionblink-session` headers from `headers()`), which join the events to that visitor's
 *  live session. At least one of `person` and `anon`; `session` needs `anon`. Events are app events or `$set`
 *  (identify); other `$` names are refused.
 *  `person` with `anon` binds that session to the person (verified): the anon must be that live session's, on the
 *  key's site, or nothing joins, and the server's person replaces the browser's claim. With only `person`, events join
 *  a session the server bound to them, else the one browser claiming them (still claimed), else none. */
export interface ServerBatch {
  v: 1
  lane: 'server'
  /** UUIDv7, the idempotency key (kept on retries of the same body). */
  batch: string
  /** Client clock (ms) at this send attempt. */
  sent_at: number
  sdk: SdkInfo & { name: 'ionblink-node' }
  /** Your user id, 1-200 characters (never an email). */
  person?: string
  /** The visitor's anonymous id (UUID), from the browser's or app's `ids()`. */
  anon?: string
  /** The visitor's session id (UUID), from `ids()`. Only with `anon`. */
  session?: string
  events: ServerEvent[]
}

/** A server event: an app event (`e` not starting with `$`) or `$set` with `{ id, ...traits }`. */
export interface ServerEvent {
  t: number
  e: string
  p?: Props
}

/** `basic` mode: one beacon per page (web) or screen (mobile), sent when the page is left or hidden. No ids, no
 *  timestamps from the device, no device reads. The server derives country, device class and bot flags from the
 *  request, then keeps only aggregate counters. */
export interface BasicBeacon {
  v: 1
  lane: 'basic'
  sdk: SdkInfo
  /** Path with the query removed (web), or the screen's route pattern (mobile). */
  page: string
  /** 1 if this beacon counts a page view; 0 for a follow-up beacon of the same page (more event names). */
  view: 0 | 1
  /** Referrer origin only (`https://news.example.com`). Web only. */
  ref?: string
  utm?: Utm
  /** Event names (no properties) with counts since the last beacon. */
  names?: Record<string, number>
  /** SDK internal errors on this page (no details in basic mode). */
  err?: number
}

/** POST answer body (optional), with any 2xx (ingest answers 202). */
export interface BatchAnswer {
  /** The server's cadence hint under backpressure, seconds (clamped to 2..60 by the SDK). The events lane flushes
   *  every `flush_s` and the replay lane every max(10, 2 × flush_s) seconds until the next answer changes it. */
  flush_s?: number
  /** `off`: stop replay for this session (quota). */
  replay?: 'off'
}

// ---------------------------------------------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------------------------------------------

export interface Utm {
  source?: string
  medium?: string
  campaign?: string
  term?: string
  content?: string
}

export type ReplayOffReason =
  | 'mode' // capture mode is not `replay`: the page's own `mode` (before 0.1.15 also the two below)
  | 'consent' // the visitor chose less than replay (consent())
  | 'gpc' // the browser sends Global Privacy Control, which caps capture at `full`
  | 'sampled_out'
  | 'remote_off'
  | 'no_config' // remote config did not arrive; replay fails closed
  | 'killed'
  | 'crawler'
  | 'blocked_path'
  | 'dom_too_large'
  | 'budget'
  | 'load_failed'
  | 'unsupported'

export interface WebContext {
  /** URL with query values masked except utm_* and ad click ids; emails and long tokens in the path redacted. */
  page: { url: string; path: string; title?: string; referrer?: string }
  utm?: Utm
  click_id?: { gclid?: string; fbclid?: string; msclkid?: string; ttclid?: string; li_fat_id?: string }
  /** Raw user agent; parsed on the server. */
  ua: string
  /** navigator.userAgentData.brands (low entropy). */
  brands?: { b: string; v: string }[]
  screen: { w: number; h: number; dpr: number }
  viewport: { w: number; h: number }
  locale: string
  /** navigator.languages.length (0 is a headless tell). */
  languages: number
  timezone: string
  app?: { version?: string; build?: string }
  mode: CaptureMode
  mask: MaskLevel
  consent: { analytics: boolean; replay: boolean }
  replay: { on: boolean; off_reason?: ReplayOffReason }
  automation?: WebAutomation
  /** `?ib_test=<token>`: kept for the tab, never counted. */
  test?: string
  /** localhost, 127.0.0.1, *.local */
  dev?: boolean
}

/** Page-constant environment hints, read once per page. The client never labels a visitor; the server decides. */
export interface WebAutomation {
  webdriver?: boolean
  /** The tab was hidden when the SDK started (Browser Use opens a new tab and leaves the first one hidden). */
  hidden_at_start?: boolean
  /** Headless hints: 'ua_headless' | 'no_languages' | 'no_plugins' | 'no_chrome_obj' | 'brand_no_chrome' |
   *  'outer_zero' | 'viewport_eq_screen' | 'no_ua_data'. */
  headless?: string[]
  /** The DevTools-protocol serialization probe fired (Puppeteer, Playwright, Browser Use; also an open DevTools). */
  cdp?: boolean
  /** Automation globals found on window or document: 'playwright' | 'puppeteer' | 'selenium' | 'cdc' |
   *  'phantom' | 'nightmare' | 'webdriver_attr'. */
  marks?: string[]
}

export interface MobileContext {
  app: {
    id?: string
    name?: string
    version?: string
    build?: string
    runtime: 'react-native'
    expo_go?: boolean
    ota?: { update_id?: string; channel?: string; runtime?: string }
  }
  os: { name: string; version: string; api?: number }
  device: {
    model?: string
    manufacturer?: string
    kind: 'phone' | 'tablet' | 'desktop' | 'tv' | 'other'
    screen: { w: number; h: number; scale: number }
    dark?: boolean
    font_scale?: number
  }
  locale: string
  timezone: string
  mode: CaptureMode
  consent: { analytics: boolean; replay: boolean }
  /** Session replay (masked screenshots on the replay lane). `unsupported`: no native module (Expo Go, web). */
  replay: { on: boolean; off_reason?: ReplayOffReason }
  automation?: MobileAutomation
}

/** Cheap robot hints on phones. Booleans and counts only. */
export interface MobileAutomation {
  /** expo-device isDevice === false, or emulator build strings. */
  emulator?: boolean
  /** React Native's Platform.isTesting (test runners). */
  testing?: boolean
  /** Tap shapes since the last batch, from touches seen at the provider's root view. */
  taps?: {
    n: number
    /** touch start and end with the same timestamp (adb input tap) */
    zero_hold: number
    /** hold of 100 ± 5 ms (UiAutomator click) */
    hold_100ms: number
    /** within 4 pt of the previous tap */
    same_spot: number
    /** coefficient of variation of the gaps between taps (when ≥ 8 taps) */
    gap_cv?: number
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------------------------

/** What was clicked. Text is masked by level and scrubbed of PII. */
export interface Target {
  tag: string
  /** Visible text, at most 64 characters; absent inside `[data-ib-mask]` and at level `text`. */
  text?: string
  /** aria-label, title or alt. */
  label?: string
  role?: string
  /** Short selector: tag + id or data-ib-name/data-testid + up to 2 classes, at most 3 ancestors. */
  sel: string
  /** Links: path with query values masked. */
  href?: string
  /** data-ib-name when the site set one. */
  name?: string
  rect?: [x: number, y: number, w: number, h: number]
}

/** Per-page agent signals: running aggregates computed in O(1) per input event; no coordinate streams. Sent as
 *  `$signals` on hidden, on pagehide, at each SPA page change, and every 30 s while there is new input. The
 *  features are the ones that best separate people from agents in our tests: gap CV and act-think rhythm (from `acts`),
 *  click offset, fast flicks, idle share, approach points per click, press and hover times, 100 px wheel notches. */
export interface Sig {
  /** ms from the page start to this summary. */
  page_ms: number
  /** Time to first interaction (pointer move or press, key, wheel, touch, scroll), ms from the page start. */
  ttfi_ms?: number
  pointer: 'mouse' | 'touch' | 'pen' | 'none'
  /** Pointer positions resampled to 10 Hz. */
  moves: number
  /** 100 ms steps between consecutive resampled points (≤ 1 s apart). */
  steps: number
  /** Steps longer than 300 px (no agent, humanizer included, makes them). */
  flicks: number
  /** Shannon entropy, bits (0..3), of the 8-way direction of steps. */
  dir_entropy?: number
  /** Approaches (resampled points in the 2 s before a click): median chord / path length, 1 = a straight line. */
  straight_med?: number
  /** Approaches: median of the mean absolute turning angle, radians. */
  turn_med?: number
  clicks: number
  /** Median resampled points in the 2 s before each click. */
  move_per_click_med?: number
  /** Clicks with fewer than 2 resampled points in the 2 s before. */
  no_approach: number
  /** Click offset from the target's centre: hypot(dx/(w/2), dy/(h/2)), median. 0 = centre, 1 = edge. */
  offset_med?: number
  /** Clicks within 3% of the centre. */
  offset_lt3: number
  press_ms_med?: number
  /** Presses shorter than 25 ms. */
  press_lt25: number
  /** Last pointer move to click, median ms. */
  hover_ms_med?: number
  wheel: number
  /** Wheel events with deltaMode 0 and |deltaY| an exact non-zero multiple of 100. */
  wheel_100: number
  /** Scroll events of the page itself (the window), when its position changed; at most one a frame. */
  scrolls: number
  /** Scroll events inside an element (not the page) that moved it vertically, at most one a frame, within 1 s of pointer,
   *  key or wheel input or of that element's last counted scroll (a page scrolling itself isn't counted): apps that scroll a
   *  div (React Native Web, app shells) report their scrolling here, while `scrolls` stays 0. Not in `scroll_bursts`,
   *  `scroll_jumps`, `scroll_dy_med` or `acts`. Absent from older SDKs. */
  inner_scrolls?: number
  /** Scroll bursts (a new burst after 700 ms quiet). */
  scroll_bursts: number
  /** Scrolls of at least one viewport height in one event. */
  scroll_jumps: number
  /** Median |dy| per scroll event, px. */
  scroll_dy_med?: number
  /** keydown count (key classes only, never keys). */
  keys: number
  /** Inter-key interval median and coefficient of variation (gaps under 3 s). */
  iki_med?: number
  iki_cv?: number
  backspaces: number
  /** Input events adding ≥ 5 characters at once (paste, insertText, autofill): counted, never read. */
  inserts: number
  /** Share of clicks and keys with isTrusted (1 when none). */
  trusted_share: number
  /** Action times, ms after the page start: clicks, scroll bursts, input bursts (new after 1,500 ms quiet). At most
   *  200. The server computes gap CV, mean gap, act-think rhythm (share within ±35% of the median) and idle share. */
  acts: number[]
  copies: number
  pastes: number
  /** The page's deepest scroll so far (%) and its engaged time (ms), as `$page_leave` has them: a page hidden for good
   *  without a pagehide (in-app browsers, a killed tab) sends no `$page_leave`. When the page itself never scrolled,
   *  the depth is that of its tallest scrolled container (at least half the viewport tall), if one was scrolled. */
  scroll_pct?: number
  engaged_ms?: number
  /** Time hidden, number of times hidden, number of window blurs. */
  hidden_ms: number
  hides: number
  blurs: number
}

export interface SystemEvents {
  $set: { id?: string; email?: string; name?: string; [trait: string]: Json | undefined }
  $consent: { mode: CaptureMode; analytics: boolean; replay: boolean; source?: string }
  /** `nav_type` (since 0.1.18, web): a full load's (`nav: 'load'`) way in, the browser's own
   *  (`PerformanceNavigationTiming.type`): a Back or Forward press (`back_forward`) or a reload is the visitor's doing,
   *  not the site redirecting them. Absent from older SDKs and on SPA navigations. */
  $page: { path: string; from?: string; nav: 'load' | 'push' | 'replace' | 'pop' | 'hash' | 'bfcache' | 'manual'; nav_type?: 'navigate' | 'reload' | 'back_forward' | 'prerender'; title?: string; props?: Props }
  /** engaged_ms (visible time with input gaps capped at 5 s) and scroll_pct (deepest scroll) come from the extras
   *  chunk; they are absent when it never loaded on that page. */
  $page_leave: { path: string; ms: number; engaged_ms?: number; scroll_pct?: number }
  $click: { x: number; y: number; target?: Target }
  $rage_click: { n: number; x: number; y: number; target?: Target }
  $dead_click: { target?: Target }
  $field: { action: 'focus' | 'blur' | 'change'; field: { type: string; label?: string; name?: string; sensitive?: true } }
  /** Text copied: where it was (the element holding the selection, or the field) and how many characters; never the
   *  text. `cut`: cut from a field. */
  $copy: { target?: Target; chars: number; cut?: true }
  /** Something pasted into a field or editor: which one, never what. */
  $paste: { field: { type: string; label?: string; name?: string } }
  /** Enter or Escape, or a shortcut with Cmd or Ctrl (`meta+k`, `ctrl+enter`), and the field it was pressed in; never a
   *  character typed without one, and nothing in a never-captured field. */
  $key: { key: string; field?: { type: string; label?: string; name?: string } }
  $form_start: { form?: string; action?: string; fields: number; types: string[] }
  $form_submit: { form?: string; action?: string; fields: number; types: string[] }
  /** `n`: occurrences of the same error so far (repeats are sent sparingly). `fatal`: mobile, the app is crashing. */
  $error: { kind: 'js' | 'promise' | 'csp'; type: string; message: string; source?: string; stack?: string; n?: number; fatal?: true }
  /** `lcp_el`: the largest paint's element, as a short selector (`Target.sel`). */
  $vitals: { lcp?: number; lcp_el?: string; inp?: number; cls?: number; fcp?: number; ttfb?: number }
  $signals: Sig
  $replay: { state: 'started' | 'stopped'; reason?: string }
  /** An SDK-internal error, reported once per page (later ones are counted in `n`). Never the host page's errors. */
  $sdk_error: { where: string; type: string; message: string; n: number }
  // mobile
  $screen: { name: string; from?: string }
  $app_open: { cold: boolean }
  $app_background: { fg_ms: number }
  $app_install: Record<string, never>
  $app_update: { from_version?: string; from_build?: string }
  $tap: { x: number; y: number; screen?: string }
  $rage_tap: { n: number; x: number; y: number; screen?: string }
}

export type SystemEventName = keyof SystemEvents

/** The reserved `$` names. `event('$anything')` from app code is refused by the SDKs. */
export const SYSTEM_EVENTS = [
  '$set', '$consent', '$page', '$page_leave', '$click', '$rage_click', '$dead_click', '$field', '$form_start',
  '$form_submit', '$error', '$vitals', '$signals', '$replay', '$sdk_error', '$screen', '$app_open', '$app_background',
  '$app_install', '$app_update', '$tap', '$rage_tap', '$copy', '$paste', '$key',
] as const satisfies readonly SystemEventName[]

export type SystemEvent = { [K in SystemEventName]: { t: number; e: K; p: SystemEvents[K] } }[SystemEventName]

/** An app event from `event(name, props)`: name 1-64 characters, not starting with `$`. */
export interface CustomEvent {
  t: number
  e: string
  p?: Props
}

/** One event. `t` is client ms since the epoch. */
export type Event = SystemEvent | CustomEvent

// ---------------------------------------------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------------------------------------------

/** An rrweb event as rrweb 2.x emits it (type 0-6). Masking already happened in the browser or on the phone. */
export interface RrwebEvent {
  type: 0 | 1 | 2 | 3 | 4 | 5 | 6
  data: unknown
  timestamp: number
}

/** The web recorder's visibility markers (ionblink-js, Unreleased): a Custom event (`type: 5`) `{ tag, payload: {} }`
 *  when the tab hides (`$hidden`, in the chunk the hide sends) and when it's visible again (`$visible`). A recording
 *  that starts hidden (a restart too) begins with `$hidden` after its full snapshot; one that starts after a hidden stop (replay
 *  pauses 60 s into a hide) begins with `$visible`. A player skips from `$hidden` to the next `$visible` or the next
 *  full snapshot; a `$visible` with no `$hidden` before it means nothing. */
export type ReplayVisibilityTag = '$hidden' | '$visible'

/** The console and network plugins' names (`data.plugin` of a type 6 event). */
export const CONSOLE_PLUGIN = 'rrweb/console@1'
export const NETWORK_PLUGIN = 'rrweb/network@1'

/** A console line, as rrweb's console plugin shapes it: `{ type: 6, data: { plugin: 'rrweb/console@1', payload },
 *  timestamp }`. Sent by the inspector chunk only when the site turned console capture on (`RemoteConfig.replay.console`)
 *  and the session is recorded. `timestamp` is when the line was logged. */
export interface ConsolePayload {
  level: 'log' | 'info' | 'warn' | 'error'
  /** Stack frames of an error ('at load (https://example.com/app.js:10:5)'), query strings removed; [] for other lines. */
  trace: string[]
  /** Each argument as JSON text (a string argument is a JSON string), masked like page text, every argument together
   *  at most 2,000 characters. A cut argument ends in '…' and is no longer valid JSON: show it as text. */
  payload: string[]
}

/** One request, in IonBlink's network plugin shape (modelled on rrweb/network@1): `{ type: 6, data: { plugin:
 *  'rrweb/network@1', payload: { requests } }, timestamp }`. fetch and XHR only; never headers, never bodies. The event's
 *  `timestamp` is when it was sent (after the request ended); `startTime` places the request. */
export interface NetworkRequest {
  /** Origin and path. The query and fragment are dropped (except the page's `replay.network.keepParams`, values
   *  scrubbed), and a path segment carrying an email, a long id or a token is ':redacted'. A `data:` or `blob:` URL is
   *  its scheme alone. */
  url: string
  /** Absent for a request made before capture started (`isInitial`). */
  method?: string
  initiatorType: 'fetch' | 'xmlhttprequest'
  /** HTTP status. 0: no readable response (failed, aborted, timed out, or an opaque no-cors answer). */
  status?: number
  /** Why there was no response. */
  error?: 'failed' | 'aborted' | 'timeout'
  /** Epoch ms. */
  startTime: number
  endTime?: number
  /** Bytes, from PerformanceResourceTiming: 0 when served from cache, or cross-origin without Timing-Allow-Origin. */
  transferSize?: number
  encodedBodySize?: number
  /** Ms per phase, when the browser exposes them (same origin, or Timing-Allow-Origin). */
  timing?: { dns?: number; connect?: number; tls?: number; wait?: number; download?: number }
  /** Made before capture started (the page's load), read from the browser's resource timing buffer. */
  isInitial?: true
}

export interface NetworkPayload {
  requests: NetworkRequest[]
}

/** The custom event (type 5, `data.tag`) that opens each full snapshot of a phone's replay: the frames are pictures,
 *  already masked on the device (a server can't mask them again, so public links must not show them). */
export const MOBILE_REPLAY_TAG = 'ib.mobile'
export interface MobileReplayMark {
  v: 1
  platform: string
  /** the frames' image format */
  format: 'image/jpeg' | 'image/webp'
  /** the masking level the frames were captured at */
  mask: MaskLevel
}

// ---------------------------------------------------------------------------------------------------------------
// SDK performance
// ---------------------------------------------------------------------------------------------------------------

export interface WebPerf {
  /** Main-thread time the SDK used on this page, from performance.now() around every SDK task. */
  main_ms: { total: number; max_task: number; over_4: number; over_50: number }
  bytes_sent: number
  /** Batches waiting (memory + IndexedDB). */
  queued: number
  /** Batches dropped after a 4xx. */
  dropped: number
  /** Internal SDK errors caught on this page (the first one is also sent as $sdk_error). */
  errors: number
}

// ---------------------------------------------------------------------------------------------------------------
// Remote config: GET {host}/v1/config/<key>
// ---------------------------------------------------------------------------------------------------------------

/** Parsed with hand-written guards: unknown keys ignored, wrong types fall back to defaults, numbers clamped. It can
 *  only make the SDK quieter or more private, with two exceptions the site's owner sets in IonBlink: the masking level
 *  below, and (audited there)
 *  `replay.console` and `replay.network` add console lines and request timings to sessions that are recorded anyway,
 *  through the SDK's own inspector chunk (loaded from where the other chunks load, with integrity), and the page's init
 *  options can refuse them. Its `replay.mask` is the site's masking setting: it decides the level when the page sets
 *  none, and only raises a level the page set. It can't change where data goes or load code from anywhere else. */
export interface RemoteConfig {
  /** The visitor's region needs consent before `full` (EEA, UK, CH, Quebec, unknown). Server-side from the request's
   *  country; until it arrives the web SDK guesses from the timezone. */
  region_requires_consent: boolean
  replay: {
    /** 0..1: share of sessions recorded, decided by fnv1a(session id). Default 0 when absent (fails closed). */
    sample: number
    on?: boolean
    /** The site's masking level: the level when the page or app sets none, otherwise the stricter of the two. An SDK
     *  older than `off` ignores a level it doesn't know and keeps its own default. */
    mask?: MaskLevel
    /** Extra selectors (≤ 50, ≤ 200 chars each). */
    mask_selectors?: string[]
    block_selectors?: string[]
    /** true: record console lines (`rrweb/console@1`) in this recorded session. Absent or anything else: off. The
     *  page's `replay.console: false` wins. */
    console?: boolean
    /** true: record fetch and XHR timings (`rrweb/network@1`) in this recorded session. Absent or anything else: off.
     *  The page's `replay.network: false` wins. */
    network?: boolean
    /** How phones record (ionblink-react-native); each field absent keeps the SDK's default (`PHONE_REPLAY`). */
    phone?: PhoneReplayConfig
  }
  /** true: the SDK stops everything for this site. Entries match this SDK's name and version. */
  kill: boolean | KillEntry[]
  /** Seconds the SDK may cache this config (default 300). */
  ttl_s?: number
  /** Events-lane flush cadence hint, seconds. */
  flush_s?: number
  /** Turn autocapture families off. */
  auto?: { clicks?: boolean; forms?: boolean; errors?: boolean; vitals?: boolean; signals?: boolean }
}

/** Phone replay knobs, read from the remote config so a server change reaches apps already in the stores. The SDK
 *  clamps each one (consent.ts `phoneKnobs`). */
export interface PhoneReplayConfig {
  /** Ms between looks while the screen changes (250..10000, default 1000). */
  frame_ms?: number
  /** The longest gap once the screen stops changing: the gap doubles after 3 unchanged looks up to this (default 8000). */
  idle_ms?: number
  /** Picture quality, 0.1..0.9 (default 0.4): WebP on both platforms (JPEG on iOS without libwebp). */
  quality?: number
  /** Widest frame in pixels, 160..1080 (default 480; frames are one pixel per point below that). */
  max_width?: number
  /** Main-thread milliseconds a second the phone may spend looking, on average (2..100, default 20). */
  budget_ms?: number
}

export interface KillEntry {
  sdk?: SdkInfo['name']
  /** Exact versions ('0.1.0') or prefixes ending in '*' ('0.1.*'). Absent = every version. */
  versions?: string[]
  /** What stops. Default 'replay'. */
  what?: 'replay' | 'auto' | 'all'
}
