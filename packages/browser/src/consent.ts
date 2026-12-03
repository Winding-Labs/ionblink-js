// GENERATED from packages/shared/src/consent.ts by `bun run sync`. Edit that file, not this copy.
// Capture modes, consent, remote config, sampling and the kill switch: the rules every SDK follows the same way (the web
// SDK and ionblink-react-native share this file). Pure functions: each SDK's core owns the transitions.

import type { CaptureMode, KillEntry, MaskLevel, PhoneReplayConfig, RemoteConfig } from './protocol'

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)

/** FNV-1a, 32 bit. Deterministic sampling and short storage-key suffixes. */
export function fnv1a(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0
  return h
}

/** Whether this session is recorded: the same session id always gets the same answer, on every SDK. `local` is the
 *  app's own sample, which can only lower the site's. */
export const sampledIn = (session: string, sample: number, local = 1): boolean => fnv1a(session) % 10000 < Math.min(sample, local) * 10000

export const MODES: CaptureMode[] = ['off', 'basic', 'full', 'replay']
export const rank = (m: CaptureMode): number => MODES.indexOf(m)
export const minMode = (a: CaptureMode, b: CaptureMode): CaptureMode => (rank(a) <= rank(b) ? a : b)
export const isMode = (m: unknown): m is CaptureMode => MODES.indexOf(m as CaptureMode) >= 0

/** Masking levels, least to most strict. */
export const ORDER: MaskLevel[] = ['off', 'inputs', 'controls', 'text']
export const stricter = (a: MaskLevel, b: MaskLevel | undefined): MaskLevel =>
  b && ORDER.indexOf(b) > ORDER.indexOf(a) ? b : a
/** The level a recording uses: the page's (or app's) own level raised by the site's setting; with no own level, the
 *  site's setting (`off` included); `before` until the site's setting is known. */
export const levelOf = (own: MaskLevel | undefined, site: MaskLevel | undefined, before: MaskLevel): MaskLevel =>
  own ? stricter(own, site) : site || before

/** EEA (incl. EU overseas departments), UK, Switzerland, and the zones that cover Quebec. Unknown or UTC counts as
 *  "requires consent": a wrong guess only ever errs towards asking. The server's answer replaces this guess. */
const OPT_IN_TZ =
  /^(Europe\/|Atlantic\/(Reykjavik|Canary|Madeira|Azores|Fae?roe)|Arctic\/Longyearbyen|Africa\/Ceuta|Asia\/(Nicosia|Famagusta)|Indian\/(Reunion|Mayotte)|America\/(Guadeloupe|Martinique|Cayenne|St_Barthelemy|Marigot|Montreal|Toronto|Blanc-Sablon)|UTC$|Etc\/|GMT$)/

let tzName: string | undefined

/** The IANA zone, read once. Temporal answers at once; Intl's first formatter loads locale data (~5 ms). */
export function timezone(): string {
  if (tzName === undefined) {
    try {
      const T = (globalThis as { Temporal?: { Now: { timeZoneId(): string } } }).Temporal
      tzName = (T ? T.Now.timeZoneId() : Intl.DateTimeFormat().resolvedOptions().timeZone) || ''
    } catch (e) {
      tzName = '' // no Intl: unknown, which means "requires consent"
    }
  }
  return tzName
}

export function tzRequiresConsent(tz: string): boolean {
  return !tz || OPT_IN_TZ.test(tz)
}

export interface ModeInput {
  /** A recorded choice from consent(), if any. */
  choice?: CaptureMode
  /** The most this site captures (init option `mode`, default 'replay'). */
  max: CaptureMode
  /** The region (server answer, else the timezone guess) or the site needs consent before `full`. */
  requiresConsent: boolean
  /** Remote config killed this SDK entirely. */
  killed?: boolean
  /** The browser sends Global Privacy Control: without a choice, never more than `full` (no replay). */
  gpc?: boolean
}

export function resolveMode(i: ModeInput): CaptureMode {
  if (i.killed) return 'off'
  if (i.choice) return minMode(i.choice, i.max)
  const max = i.gpc ? minMode('full', i.max) : i.max
  if (i.requiresConsent) return minMode('basic', max)
  return max
}

/** Whether the visitor's region asks for consent. The server's answer (it sees the visitor's IP) replaces the timezone
 *  guess, except when requests go through a first-party proxy (any apiHost): then the server sees the proxy's IP, and
 *  the guess stays a floor, so a proxy in the US can't switch consent off for a visitor in Europe. */
export const regionAsks = (server: boolean | undefined, tz: boolean, proxied: boolean): boolean =>
  server === undefined ? tz : server || (proxied && tz)

/** consent() accepts a mode name or `{ analytics, replay }`. */
export function choiceToMode(c: unknown): CaptureMode | null {
  if (isMode(c)) return c
  if (c && typeof c === 'object') {
    const o = c as { analytics?: unknown; replay?: unknown }
    if (o.analytics === false) return 'basic'
    if (o.analytics === true) return o.replay === true ? 'replay' : 'full'
    if (o.replay === true) return 'replay'
    if (o.replay === false) return 'full'
  }
  return null
}

// ---------------------------------------------------------------------------------------------------------------
// Remote config: hand-written guards. Wrong types fall back to defaults; numbers are clamped; replay fails closed.
// ---------------------------------------------------------------------------------------------------------------

export function parseConfig(j: unknown): RemoteConfig | null {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null
  const o = j as Record<string, unknown>
  const r = (o.replay && typeof o.replay === 'object' ? o.replay : {}) as Record<string, unknown>
  const cfg: RemoteConfig = {
    region_requires_consent: o.region_requires_consent !== false, // missing = true (errs towards asking)
    replay: {
      sample: typeof r.sample === 'number' && isFinite(r.sample) ? clamp(r.sample, 0, 1) : 0,
      on: r.on !== false,
      // console and network capture: only an explicit true (the site's setting) turns either on
      console: r.console === true,
      network: r.network === true,
    },
    kill: false,
  }
  if (ORDER.indexOf(r.mask as MaskLevel) >= 0) cfg.replay.mask = r.mask as MaskLevel
  // selectors are checked by the replay chunk (strings this browser can parse, at most 50)
  if (Array.isArray(r.mask_selectors)) cfg.replay.mask_selectors = r.mask_selectors
  if (Array.isArray(r.block_selectors)) cfg.replay.block_selectors = r.block_selectors
  if (o.kill === true) cfg.kill = true
  // entries are checked where they are used (killLevel): unknown fields are ignored there
  else if (Array.isArray(o.kill)) cfg.kill = o.kill.filter((k): k is KillEntry => !!k && typeof k === 'object').slice(0, 20)
  if (typeof o.ttl_s === 'number' && isFinite(o.ttl_s)) cfg.ttl_s = clamp(o.ttl_s, 30, 86400)
  if (typeof o.flush_s === 'number' && isFinite(o.flush_s)) cfg.flush_s = clamp(o.flush_s, 1, 60)
  // only `false` values matter (checked where used)
  if (o.auto && typeof o.auto === 'object') cfg.auto = o.auto as RemoteConfig['auto']
  return cfg
}

/** '0.1.0' (exact) or a prefix ending in '*' ('0.1.*', '0.*'). */
export function versionMatches(v: string, spec: string): boolean {
  return spec.charAt(spec.length - 1) === '*' ? v.indexOf(spec.slice(0, -1)) === 0 : v === spec
}

/** What the kill switch stops for this SDK: 'all' > 'auto' > 'replay', or null. */
export function killLevel(cfg: RemoteConfig | null, sdk: string, version: string): 'all' | 'auto' | 'replay' | null {
  if (!cfg || !cfg.kill) return null
  if (cfg.kill === true) return 'all'
  let lvl: 'all' | 'auto' | 'replay' | null = null
  const order = ['replay', 'auto', 'all']
  for (const k of cfg.kill) {
    if (k.sdk && k.sdk !== sdk) continue
    if (Array.isArray(k.versions) && !k.versions.some((s) => typeof s === 'string' && versionMatches(version, s))) continue
    const w = k.what === 'auto' || k.what === 'all' ? k.what : 'replay'
    if (!lvl || order.indexOf(w) > order.indexOf(lvl)) lvl = w
  }
  return lvl
}

// ---------------------------------------------------------------------------------------------------------------
// Phone replay knobs (ionblink-react-native): how often and how well the phone looks, from `replay.phone` in the
// remote config, so a server change reaches apps already in the stores. Absent or wrong values keep the defaults.
// ---------------------------------------------------------------------------------------------------------------

export const PHONE_REPLAY: Required<PhoneReplayConfig> = { frame_ms: 1000, idle_ms: 8000, quality: 0.4, max_width: 480, budget_ms: 20 }

export function phoneKnobs(j: unknown): Required<PhoneReplayConfig> {
  const o = (j && typeof j === 'object' ? (j as { replay?: { phone?: unknown } }).replay : null) || {}
  const p = (o.phone && typeof o.phone === 'object' ? o.phone : {}) as Record<string, unknown>
  const num = (v: unknown, d: number, lo: number, hi: number): number => (typeof v === 'number' && isFinite(v) ? clamp(v, lo, hi) : d)
  const frame = num(p.frame_ms, PHONE_REPLAY.frame_ms, 250, 10000)
  return {
    frame_ms: frame,
    idle_ms: num(p.idle_ms, PHONE_REPLAY.idle_ms, frame, 60000),
    quality: num(p.quality, PHONE_REPLAY.quality, 0.1, 0.9),
    max_width: Math.round(num(p.max_width, PHONE_REPLAY.max_width, 160, 1080)),
    budget_ms: num(p.budget_ms, PHONE_REPLAY.budget_ms, 2, 100),
  }
}
