// GENERATED from packages/shared/src/scrub.ts by `bun run sync`. Edit that file, not this copy.
// PII scrubbing before anything leaves the browser. Each pattern is replaced by '*' of the same
// length, so replayed layouts keep their shape. A cheap pre-check skips most strings (no digit, no '@', short).
// Every pattern runs in linear time: page text is unbounded (a replayed text node, a comment someone posted), so an
// unbounded quantifier before a required character would let one crafted string freeze every visitor's tab.

// RFC 5321 bounds (64-character local part, 253-character domain) keep the backtracking linear
const EMAIL = /[^\s@<>()[\]"',;:]{1,64}@[^\s@<>()[\]"',;:]{1,253}\.[a-z]{2,}/gi
// a header part over 500 characters is still caught piece by piece by TOKEN
const JWT = /\beyJ[\w-]{6,500}\.[\w-]{6,}\.[\w-]{6,}/g
/** API keys by their prefix (Stripe, IonBlink, OpenAI, Anthropic, GitHub, Slack, AWS, Google). */
export const KEYS = /\b(?:sk_(?:live|test)_|[rp]k_live_|ib_sk_|sk-(?:proj|ant)-|gh[opsu]_|github_pat_|xox[abpr]-|AKIA|AIza|ya29\.)[\w.-]{8,}/g
const SSN = /\b\d{3}-\d{2}-\d{4}\b/g
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g
const DIGITS = /\+?\(?\d[\d\s().-]{7,}\d/g
const TOKEN = /[A-Za-z0-9_-]{32,}/g

const stars = (m: string): string => m.replace(/\S/g, '*')

function luhn(d: string): boolean {
  let sum = 0
  let alt = false
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48
    if (alt) {
      n *= 2
      if (n > 9) n -= 9
    }
    sum += n
    alt = !alt
  }
  return sum % 10 === 0
}

/** Card numbers (13-19 digits passing Luhn), and with `phones` phone numbers (9-15 digits with separators or a
 *  leading +). Without `phones`, a number written with a leading + is a phone, never a card, and a run grouped like a
 *  card (4 digits not starting with 0, 4 more, then more: a card number half typed) is still starred; national phone
 *  numbers start with 0 and stay. */
function digitRun(m: string, phones: boolean): string {
  const d = m.replace(/\D/g, '')
  if (d.length >= 13 && d.length <= 19 && luhn(d) && (phones || m.charAt(0) !== '+')) return stars(m)
  if (phones && d.length >= 9 && d.length <= 15 && /^\+|[\s().-]/.test(m) && !/^\d{4}-\d{2}-\d{2}/.test(m)) return stars(m)
  if (!phones && d.length >= 9 && /^[1-9]\d{3}[ -]\d{4}(\d|[ -]\d)/.test(m)) return stars(m)
  return m
}

function scrubWith(s: string, contacts: boolean): string {
  if (!s) return s
  const at = contacts && s.indexOf('@') >= 0
  const digit = /\d/.test(s)
  if (!at && !digit && s.length < 32) return s
  if (at) s = s.replace(EMAIL, stars)
  if (s.length >= 20) s = s.replace(JWT, stars).replace(KEYS, stars)
  if (digit) {
    s = s.replace(SSN, stars).replace(IBAN, stars).replace(DIGITS, (m) => digitRun(m, contacts))
  }
  if (s.length >= 32) s = s.replace(TOKEN, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? stars(m) : m))
  return s
}

/** Replaces emails, card numbers, phone numbers, IBANs, US SSNs, JWTs, API keys and long tokens. */
export function scrub(s: string): string {
  return scrubWith(s, true)
}

/** Replaces card numbers, IBANs, US SSNs, JWTs, API keys and long tokens; emails and phone numbers stay. What a replay
 *  at level `off` does to page text and typed values: what people see and type, as it is, except secrets and card-like
 *  numbers. */
export function scrubSecrets(s: string): string {
  return scrubWith(s, false)
}

const CLICK_IDS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid', 'ttclid', 'li_fat_id', 'twclid']

/** A path segment that carries an email, a long token, a long number or a `key=value` pair (an OAuth redirect into a
 *  hash route: `#/access_token=…&token_type=bearer`) becomes ':redacted'. */
export function seg(p: string): string {
  return p
    .split('/')
    .map((x) => {
      let d = x
      try {
        d = decodeURIComponent(x)
      } catch (e) {
        return ':redacted' // a malformed escape is not worth risking
      }
      return d.indexOf('@') >= 0 || d.indexOf('=') >= 0 || /^\d{9,}$/.test(d) || (d.length >= 24 && /\d/.test(d) && /^[\w-]+$/.test(d)) || scrub(d) !== d
        ? ':redacted'
        : x
    })
    .join('/')
}

export interface MaskedUrl {
  url: string
  path: string
}

/** Query values become '*' except utm_*, ad click ids and `keep`; the path is redacted segment by segment. A hash
 *  is kept only when it is a route (`#/settings`). */
export function maskUrl(href: string, keep: string[] = []): MaskedUrl {
  let u: URL
  try {
    u = new URL(href, typeof location !== 'undefined' ? location.href : 'http://localhost/')
  } catch (e) {
    return { url: '', path: '' }
  }
  const path = seg(u.pathname) + (u.hash.indexOf('#/') === 0 ? seg(u.hash.split('?')[0]!) : '')
  let q = ''
  u.searchParams.forEach((v, k) => {
    const ok = k.indexOf('utm_') === 0 || CLICK_IDS.indexOf(k) >= 0 || keep.indexOf(k) >= 0
    q += (q ? '&' : '?') + encodeURIComponent(k) + '=' + (ok ? encodeURIComponent(scrub(v)) : '*')
  })
  return { url: u.origin + path + q, path }
}

/** Basic mode: the path only, the query removed. */
export function basicPath(href: string): string {
  return maskUrl(href).path
}

export function utmOf(search: string): { utm?: Record<string, string>; click?: Record<string, string> } {
  const out: { utm?: Record<string, string>; click?: Record<string, string> } = {}
  let p: URLSearchParams
  try {
    p = new URLSearchParams(search)
  } catch (e) {
    return out
  }
  p.forEach((v, k) => {
    if (k.indexOf('utm_') === 0 && v) (out.utm ||= {})[k.slice(4)] = scrub(v).slice(0, 200)
    else if (CLICK_IDS.indexOf(k) >= 0 && v) (out.click ||= {})[k] = v.slice(0, 200)
  })
  return out
}
