// Public API types and the internal contracts between the core and its lazy chunks (extras, replay, inspector).

import type { CaptureMode, Json, MaskLevel, Props, RemoteConfig, ReplayOffReason, RrwebEvent, Sig, WebAutomation } from './protocol'
import type { QueueStore } from './transport'

export interface AutocaptureOptions {
  /** $click, $rage_click, $dead_click */
  clicks?: boolean
  /** $form_start, $form_submit, $field (never values) */
  forms?: boolean
  /** $error */
  errors?: boolean
  /** $vitals */
  vitals?: boolean
  /** $signals (agent signals) */
  signals?: boolean
}

export interface InitOptions {
  /** Where everything goes. Default 'https://api.ionblink.com'. A first-party proxy path ('/ib') or URL keeps
   *  requests same-origin: ingest at `${apiHost}/v1/…`, the CDN at `${apiHost}/sdk/…`. Never from remote config. */
  apiHost?: string
  /** The most this site captures. Default 'replay'; 'full' never records; 'basic' only counts. */
  mode?: CaptureMode
  /** Treat every region as opt-in: `basic` until consent() grants more. Default: decided by region. */
  requireConsent?: boolean
  /** The least this page masks, signed in or out; the site's masking setting (remote config) can only make it
   *  stricter. Without it the site's setting decides ('off' for a new site), and 'inputs' (input values hidden, page
   *  text readable) until it is known. */
  mask?: MaskLevel
  /** 'local' (default): one localStorage key, no cookie. 'cookie': also one first-party cookie of about 80 bytes
   *  (anonymous id, session id, last activity; never the person), so subdomains share the visitor. 'memory': nothing
   *  stored, ids live for one page load. */
  storage?: 'local' | 'cookie' | 'memory'
  /** Cookie domain with storage 'cookie', e.g. '.example.com'. */
  cookieDomain?: string
  /** Automatic page views, SPA route changes included. Default true. */
  pages?: boolean
  /** Autocapture families. Default all on. */
  autocapture?: boolean | AutocaptureOptions
  replay?: {
    /** 0..1; can only lower the sample remote config sets. */
    sample?: number
    /** Extra selectors whose text is masked / whose elements are blocked. */
    maskSelectors?: string[]
    blockSelectors?: string[]
    /** Path globs where replay never records ('/settings/billing*'). */
    blockPaths?: string[]
    /** Path patterns of public images on this page's origin ('/media/places/**'; `*` is one path segment, `**` any
     *  depth; at most 20). In an `<img>` src or a srcset there, a path segment made of letters, digits, `_` and `-`
     *  keeps its long id in replay, so a photo named by an id (a map place's, an upload's) still shows in the player;
     *  one with an API key or 9 digits (a phone, card or account number) is still redacted, as is any other segment
     *  that carries PII, and query values are scrubbed as always. Off at the `text` level and inside masked regions.
     *  Only for images anyone may open: a private file's id in its path is how it's reached. */
    publicImages?: string[]
    /** Path patterns, as for `publicImages`, of images on this page's origin whose pixels go into the recording: an
     *  `<img>` that only the visitor's login can load (an icon behind your API's auth, a signed URL) is broken in the
     *  player, which loads images from another origin without cookies. Once such an image has loaded, it is drawn to a
     *  canvas at most 128 px on the long side and sent as a WebP data URL (PNG in Safari) of at most 16 KB in place of its
     *  URL, once per URL; 256 KB at most per snapshot or change, 512 KB per page load. Off by default; at most 20; only
     *  the page's code can set it. Never at the `text` level, inside masked or blocked regions, typed content or a
     *  frame, with a `crossorigin` attribute, over 2 megapixels, or for a page's own `data:` or `blob:` image (an upload
     *  preview), and never for an image that isn't on this origin. List icons and logos, not people's photos:
     *  their pixels leave the browser. A signed URL's signature is still scrubbed from any URL that isn't inlined. */
    inlineImages?: string[]
    /** Console lines in recorded sessions (log, info, warn, error, uncaught errors, unhandled rejections), masked and
     *  cut to 2,000 characters a line. Off unless the site turns it on in IonBlink (Settings, Sites); `false` keeps it
     *  off whatever the site says. */
    console?: boolean
    /** fetch and XHR in recorded sessions: method, URL without its query and fragment, status, timings and size; never
     *  headers or bodies. Off unless the site turns it on in IonBlink; `false` keeps it off. `keepParams` keeps those
     *  query parameters in the URL (values scrubbed). */
    network?: boolean | { keepParams?: string[] }
  }
  /** Query keys kept in page URLs besides utm_* and ad click ids; other query values become '*'. */
  keepQuery?: string[]
  /** The app's version and build, added to context. */
  app?: { version?: string; build?: string }
  /** Console diagnostics. Default: on for localhost and with ?ib_debug=1. */
  debug?: boolean
  /** Called before an app event is queued. Return null to drop it. A throw keeps the event (and is reported). */
  beforeSend?: (e: { name: string; props: Props }) => { name: string; props: Props } | null
}

export interface Person {
  /** Your user id (pseudonymous: never an email). A different id than the current one starts a new person. */
  id?: string
  email?: string
  name?: string
  [trait: string]: Json | undefined
}

export type ConsentChoice = CaptureMode | { analytics?: boolean; replay?: boolean }

export interface IonBlinkState {
  mode: CaptureMode
  mask: MaskLevel
  replay: { on: boolean; off_reason?: ReplayOffReason }
}

export interface IonBlink {
  /** Starts the SDK. Once per page: a second call with the same key is ignored, another key warns. Never throws. */
  init(key: string, options?: InitOptions): IonBlink
  /** An app event: name 1-64 characters (not starting with '$'), JSON props. Never throws. */
  event(name: string, props?: Props): void
  /** Who the person is: traits merge. A new `id` starts a new person (reset() first). */
  set(person: Person): void
  /** set({ ...traits, id }) */
  identify(id: string, traits?: Props): void
  /** A page view by hand: only for virtual pages or with `pages: false`. */
  page(path?: string, props?: Props): void
  /** On sign-out: new anonymous id and session, person forgotten; queued events still go under the old ids. */
  reset(): void
  /** From the consent banner: a mode ('off' | 'basic' | 'full' | 'replay') or { analytics, replay }. Lowering it
   *  purges everything queued, deletes the SDK's storage and stops sending at once. */
  consent(choice: ConsentChoice): void
  /** Set the page's masking floor ('off' | 'inputs' | 'controls' | 'text'). Replay restarts with a new snapshot. */
  mask(level: MaskLevel): void
  /** Sends what is queued now. Resolves after one delivery attempt; never rejects. */
  flush(): Promise<void>
  /** Runs once the SDK is ready (soon after init). */
  ready(cb: (ib: IonBlink) => void): void
  /** Ids to join server events or a support ticket to this browser. Undefined in 'off' and 'basic'. */
  ids(): { anon: string; session: string; window: string; person?: string } | undefined
  /** This browser's ids as request headers for your own server (`x-ionblink-anon`, `x-ionblink-session`; `{}` when
   *  `ids()` is undefined). Send them with the sign-in request; there, ionblink-node's
   *  `identify({ userId, ...whoFrom(req.headers) })` binds this session to the person, and IonBlink shows them as
   *  verified. A browser's own `identify()` is only a claim: any page can call it with any id. */
  headers(): Record<string, string>
  /** Current mode, masking level and replay state. */
  state(): IonBlinkState
}

/** What the core hands the lazy replay chunk. Selector lists are raw (the chunk keeps the ones this browser parses). */
export interface ReplayApi {
  level: MaskLevel
  mask: string[]
  block: string[]
  /** Ships one chunk of rrweb events; the core wraps it in a ReplayChunk (ids, seq) for the replay lane. */
  send(events: RrwebEvent[]): void
  /** The replay flush cadence now, ms (10 s, stretched by the server's flush_s). */
  every(): number
  /** The recorder stopped itself (the page budget). */
  stop(reason: ReplayOffReason): void
  report(where: string, e: unknown): void
  /** Remote config's replay part now, and the page's replay options: the replay chunk starts the inspector when both
   *  allow console or network capture, and the inspector stops recording either once a later config turns it off. */
  cfg(): RemoteConfig['replay'] | undefined
  opts: NonNullable<InitOptions['replay']>
  /** Replay started without waiting for the visitor's consent on this page. */
  fresh: boolean
}

/** The replay state the core keeps (it goes into every batch's context and state()). */
export interface ReplayState {
  on: boolean
  off?: ReplayOffReason
  handle?: ReplayHandle
}

/** What the replay gate reads from the core, fresh on every call. */
export interface ReplayInputs {
  mode: CaptureMode
  /** The session id while a session exists (sampling hashes it). */
  sid: string
  killed: 'all' | 'auto' | 'replay' | null
  cfg: RemoteConfig | null
  /** Remote config failed (timeout, offline, invalid): replay fails closed. */
  failed: boolean
  /** The server answered `replay: 'off'` on a batch. */
  remoteOff: boolean
  path: string
  opts: NonNullable<InitOptions['replay']>
}

/** The replay controller (replayctl.ts, in the extras chunk), called by the core. */
export interface ReplayHost {
  /** Starts replay if the gate allows (after the load event or 3 s into the page). */
  maybe(): void
  /** Stops recording; no reason means paused (resumes when the page is visible again). */
  stop(reason?: ReplayOffReason): void
  /** A new snapshot: identity, session or masking changed. */
  restart(): void
  /** An SPA navigation to `path` (blocked paths stop and resume replay). */
  nav(path: string): void
}

/** What the core hands the extras chunk (agent signals, autocapture, vitals, automation hints, offline queue, and
 *  the replay controller). */
export interface XApi {
  level(): MaskLevel
  /** `active`: user activity, which extends or starts a session (default true). */
  capture(e: string, p: object, t: number, active?: boolean): void
  /** Autocapture family switches (init options, remote config, kill switch). */
  on(kind: 'clicks' | 'forms' | 'errors'): boolean
  /** Time of the last SPA navigation, for dead clicks. */
  lastNav(): number
  /** Signals are gathered only while the mode may send them (full, replay, or basic awaiting a choice). */
  collect(): boolean
  report(where: string, e: unknown): void
  rs(): ReplayInputs
  rget(): ReplayState
  rset(r: ReplayState): void
  loadReplay(): Promise<ReplayStart>
  /** Ships one chunk of rrweb events on the replay lane. */
  send(events: RrwebEvent[]): void
  /** The replay flush cadence now, ms. */
  every(): number
}

export interface XHandle {
  /** A DOM event forwarded by the core. `extra`: the click's box, scrollY, or the hidden flag; `late`: replayed from
   *  the core's early buffer. Type 'nav' resets the per-page signals. */
  ev(type: string, e: Event | null, t: number, extra: unknown, late: boolean): void
  dirty(): boolean
  summary(t: number): Sig
  /** Engaged time and scroll depth of the current page (reset by 'nav'). */
  page(t: number): { engaged_ms: number; scroll_pct: number }
  vitals(): { lcp?: number; inp?: number; cls?: number; fcp?: number; ttfb?: number }
  automation(hiddenAtStart: boolean): WebAutomation
  queue(name: string): QueueStore | null
  replay: ReplayHost
}

export type XStart = (api: XApi, navStart: number) => XHandle

export interface ReplayHandle {
  /** Ships what is buffered now (page hidden, session rotation, explicit flush). */
  flush(): void
  /** Stops recording and ships what is buffered. */
  stop(): void
}

/** Returns the recorder, or the reason it declined to record ('crawler', 'dom_too_large'). */
export type ReplayStart = (api: ReplayApi) => ReplayHandle | ReplayOffReason

/** What the replay chunk hands the inspector chunk. */
export interface InspectApi {
  /** The site's switch and the page's, read on every line and request (a later config turns either off). */
  readonly console: boolean
  readonly network: boolean
  /** The `text` mask level: the page's text in console lines is starred, as on the replay. */
  star: boolean
  /** The recording didn't wait for the visitor's consent: requests from before it may be read from the buffer. */
  fresh: boolean
  /** Query parameters a request URL keeps (values scrubbed); every other one, and the fragment, is dropped. */
  keep: string[]
  /** Adds one plugin event to the recording (the replay lane). */
  push(e: RrwebEvent): void
  report(where: string, e: unknown): void
  /** scrub.ts scrub() and seg(), the replay chunk's copies. */
  scrub(s: string): string
  seg(path: string): string
}

export interface InspectHandle {
  /** Detaches from the recording: the wrappers stay installed (another library may have wrapped them since) and pass
   *  everything straight through. Finished requests still waiting for their timings go out first. */
  stop(): void
}

export type InspectStart = (api: InspectApi) => InspectHandle
