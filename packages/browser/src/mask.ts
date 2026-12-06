// Masking: one module decides what text and which fields may leave the browser,
// for autocapture and for replay. Input values are never read here except a submit button's own label.

import type { MaskLevel } from './protocol'
import { closest } from './dom'
import { styleText } from './css'
import { KEYS, maskUrl, scrub, scrubSecrets, seg } from './scrub'

export { closest }

// substrings of name/id (case-insensitive); 'pin' only as the whole name, since it hides inside 'shipping'
const SECRET_TOKENS = ['pass', 'pwd', 'card', 'ccnum', 'cc-num', 'cvc', 'cvv', 'iban', 'ssn', 'otp', 'secret', 'token']
const named = (ts: string[]): string => ts.map((t) => `input[name*=${t} i],input[id*=${t} i],textarea[name*=${t} i]`).join(',')

/** Fields never captured at any level: passwords, one-time codes, card numbers, other secrets and hidden fields. No
 *  value, no length, no key timing (rrweb `ignoreSelector`). `data-rr-is-password`: rrweb's mark on a password field a
 *  "show password" toggle turned into text. A `tel` field is a phone only with a sign of one (autocomplete `tel…`, a
 *  name or id with phone, mobile or tel) and none of a code (`mobile_code`, `telVerify`, `mobile_pin`): sites give CVC, code and PIN
 *  boxes `type=tel` for the number pad. A field named for an email and a code or PIN (`email_code`, `emailPin`), or for
 *  a phone and a code, verification or PIN (`phoneVerificationCode`), is a code; `pin` only ends a name (`shipping`). */
export const SECRET =
  'input[type=password],input[data-rr-is-password],input[type=hidden],' +
  'input[type=tel]:not([autocomplete*=tel i]):not([name*=phone i]):not([id*=phone i]):not([name*=mobile i]):not([id*=mobile i]):not([name*=tel i]):not([id*=tel i]),' +
  '[autocomplete^=cc-],[autocomplete=one-time-code],[autocomplete=current-password],[autocomplete=new-password],' +
  'input[name=pin i],input[id=pin i],textarea[name=pin i],' +
  named(SECRET_TOKENS) +
  ',input[type=tel][name*=code i],input[type=tel][id*=code i],input[type=tel][name*=verif i],input[type=tel][id*=verif i],' +
  'input[type=tel][name$=pin i],input[type=tel][id$=pin i],' +
  (
    [
      ['email', '*=code'],
      ['email', '$=pin'],
      ['phone', '*=code'],
      ['phone', '*=verif'],
      ['phone', '$=pin'],
    ] as const
  )
    .map(([w, k]) => `input[name*=${w} i][name${k} i],input[id*=${w} i][id${k} i],textarea[name*=${w} i][name${k} i]`)
    .join(',')

/** Secrets, plus email and phone fields: what autocapture and every level but `off` keep out. At `off` a replay records
 *  what people type in email and phone fields, as it records the page's own text. */
export const SENSITIVE = SECRET + ',input[type=email],input[type=tel],[autocomplete=email],[autocomplete=tel],' + named(['email', 'phone'])

const SECRET_RE = /pass|pwd|card|cc-?num|cvc|cvv|iban|ssn|otp|secret|token|^pin$/i
const CONTACT_RE = /email|phone/i
const PHONE_RE = /phone|mobile|tel/i
/** A name or id for an email and a code or PIN, or a phone and a code, verification or PIN (SECRET's compounds). */
const codeFor = (v: string): boolean => (v.indexOf('email') >= 0 && /code|pin$/.test(v)) || (v.indexOf('phone') >= 0 && /code|verif|pin$/.test(v))

/** Interactive controls whose labels stay readable at level `controls`. */
export const CONTROLS =
  'button,a,label,nav,th,summary,option,select,legend,' +
  '[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],' +
  'input[type=submit],input[type=button],input[type=reset],[data-ib-unmask]'

// PostHog's markers count as ours, so a page that hides something from PostHog hides it from IonBlink too, whatever its
// IonBlink options say: `ph-no-capture` (PostHog's block class, which its autocapture also skips), `ph-mask` (its mask
// class), `ph-sensitive` (its autocapture never reads the text), and the two forms sites pass PostHog as selectors,
// `data-ph-mask` and, from React Native Web, which can't set a class, `testID="ph-no-capture"`.
export const MASKED = '[data-ib-mask],.ib-mask,[data-ph-mask],.ph-mask,.ph-sensitive'
export const NO_CAPTURE = '[data-ib-no-capture],.ib-no-capture,[data-ib-block],.ib-block,.ph-no-capture'
/** Masked, blocked or out of capture: text under one never goes into a click's text or a label (shortText). Images and
 *  file inputs in BLOCKED hold no text. */
const HIDDEN = MASKED + ',' + NO_CAPTURE + ',[data-testid=ph-no-capture]'

/** Hosts that browser extensions put into every page, seen in IonBlink's own replays: Readwise's highlighter (8 inline
 *  PNGs, fonts and 315 KB of CSS in its shadow root, in every full snapshot: 66% of stored replay bytes on 2026-12-05),
 *  Grammarly, TopCashback and Gigabrain. They are the visitor's tools, not the site. extensionUi finds others. */
export const EXTENSION_UI = 'readwise-tooltip-container,grammarly-desktop-integration,#tcb-extension-us-wrapper,#gigabrain-shadow-global'

/** Always blocked in replay: marked elements (ours and PostHog's), file inputs, upload previews (`blob:` and `data:`
 *  images) and browser extensions' UI. */
export const BLOCKED =
  '[data-ib-block],.ib-block,.ph-no-capture,[data-testid=ph-no-capture],input[type=file],' +
  'img[src^="blob:"],img[src^="data:"],img[srcset*="blob:"],img[srcset*="data:"],source[srcset*="blob:"],source[srcset*="data:"],' +
  'video[src^="blob:"],image[href^="data:"],image[href^="blob:"],' +
  EXTENSION_UI

/** A URL inside a browser extension's package. */
const EXT_URL = /(chrome|moz|safari-web)-extension:\/\//

/** Whether a shadow host is a browser extension's UI that EXTENSION_UI doesn't name. Its open shadow root either
 *  - loads a file from an extension (`chrome-extension://`, `moz-extension://`, `safari-web-extension://`): a `<link>`
 *    among its first elements, or its first sheet's first rule (an `@import`, an `@font-face`, a style rule's `url()`).
 *    A site's own component can't: a visitor without that extension would see it broken. Or
 *  - opens its first sheet with `:host > * { all: initial }`, the reset an extension puts between the page's CSS and its
 *    own UI, on a custom element (a hyphenated tag) the page never defined. A content script can't define custom
 *    elements, and a site's components are defined; a site's widget on a `<div>` that shuts the page's CSS out the
 *    same way is recorded too.
 *  Reads at most 3 elements, one sheet and one rule (never an `@media` or `@layer`'s whole body), so a page full of
 *  components costs nothing to check. */
export function extensionUi(el: Element | null): boolean {
  const r = el && el.shadowRoot
  if (!r) return false
  try {
    // a <link> not loaded yet isn't in styleSheets
    for (let k = r.firstElementChild, i = 0; k && i < 3; k = k.nextElementSibling, i++)
      if (k.tagName === 'LINK' && EXT_URL.test(k.getAttribute('href') || '')) return true
    // the root's first <style> or <link> sheet (happy-dom has no ShadowRoot.styleSheets), else its first adopted one
    const st = r.styleSheets ? null : (r.querySelector('style') as HTMLStyleElement | null)
    const s = (r.styleSheets ? r.styleSheets[0] : st && st.sheet) || (r.adoptedStyleSheets && r.adoptedStyleSheets[0])
    if (!s) return false
    if (s.href) return EXT_URL.test(s.href)
    const rule = s.cssRules[0] as CSSStyleRule | undefined
    // a style rule's selector and its own declarations (not its nested rules), an @import or an @font-face
    const t = !rule ? '' : rule.type === 1 ? rule.selectorText + '{' + rule.style.cssText : rule.type === 3 || rule.type === 5 ? rule.cssText : ''
    if (EXT_URL.test(t)) return true
    const name = el!.localName
    return name.indexOf('-') > 0 && t.slice(0, 40).replace(/\s+/g, '').indexOf(':host>*{all:initial') === 0 && !customElements.get(name)
  } catch (e) {
    return false // a sheet the page can't read, or no custom elements: not shown to be an extension's
  }
}

/** Also blocked at level `text`: every image and video. */
const BLOCKED_TEXT = ',img,picture,video,image'

function attr(el: Element, n: string): string {
  return (el.getAttribute(n) || '').toLowerCase()
}

let iFlag: boolean | undefined

/** Whether this engine parses the selector `i` flag (every current browser does), checked once. */
function canMatchI(doc: Document): boolean {
  if (iFlag === undefined) {
    try {
      doc.createElement('input').matches(SENSITIVE)
      iFlag = true
    } catch (e) {
      iFlag = false
    }
  }
  return iFlag
}

/** True for fields autocapture and every replay level but `off` keep out (SENSITIVE), or the same rule without
 *  selectors in an engine that can't parse the selector `i` flag. */
export function isSensitive(el: Element | null): boolean {
  if (!el || !el.tagName) return false
  return canMatchI(el.ownerDocument) ? el.matches(SENSITIVE) : looksSensitive(el)
}

/** True for fields no level ever captures (SECRET): what a replay at `off` keeps out. */
export function isSecret(el: Element | null): boolean {
  if (!el || !el.tagName) return false
  return canMatchI(el.ownerDocument) ? el.matches(SECRET) : looksSensitive(el, false)
}

/** The same rule as SENSITIVE (with `contacts` false, SECRET) without selectors (kept in step by a test). */
export function looksSensitive(el: Element, contacts = true): boolean {
  const tag = el.tagName.toLowerCase()
  if (tag !== 'input' && tag !== 'textarea') return false
  const type = attr(el, 'type')
  const ac = attr(el, 'autocomplete')
  const named = (n: string): boolean => {
    const v = attr(el, n)
    return (SECRET_RE.test(v) || (CONTACT_RE.test(v) && (contacts || codeFor(v)))) && (tag === 'input' || n === 'name')
  }
  const nm = attr(el, 'name')
  const id = attr(el, 'id')
  const phone = (ac.indexOf('tel') >= 0 || PHONE_RE.test(nm) || PHONE_RE.test(id)) && !/code|verif/.test(nm + ' ' + id) && !/pin$/.test(nm) && !/pin$/.test(id)
  return (
    (tag === 'input' &&
      (type === 'password' || type === 'hidden' || (type === 'tel' && (contacts || !phone)) || (contacts && type === 'email') || el.hasAttribute('data-rr-is-password'))) ||
    ac.indexOf('cc-') === 0 ||
    ['one-time-code', 'current-password', 'new-password'].indexOf(ac) >= 0 ||
    (contacts && (ac === 'email' || ac === 'tel')) ||
    named('name') ||
    named('id')
  )
}

export const stars = (t: string): string => t.replace(/\S/g, '*')

/** The first ~80 characters of an element's text, walking text nodes (no layout, bounded work on huge nodes). */
export function shortText(el: Element, max = 64): string {
  let out = ''
  const doc = el.ownerDocument
  if (!doc || !doc.createTreeWalker) return ''
  const w = doc.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */)
  let n = w.nextNode()
  let steps = 0
  while (n && out.length < max + 16 && steps++ < 200) {
    const p = n.parentElement
    // text inside a masked or blocked element stays out, as it does in the replay: a tap on a row that holds a hidden
    // reply or code sends the row's other words only
    if (p && !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName) && !closest(p, HIDDEN)) out += ' ' + n.nodeValue
    n = w.nextNode()
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, max)
}

/** Text of a clicked element as autocapture may send it, or undefined when the level or a mask hides it. */
export function textFor(el: Element, level: MaskLevel): string | undefined {
  if (level === 'text' || closest(el, MASKED)) return undefined
  if (level === 'controls' && !closest(el, CONTROLS)) return undefined
  const tag = el.tagName.toLowerCase()
  if (tag === 'input') {
    const type = attr(el, 'type')
    // a button-like input's value is its visible label, not user data
    if (type === 'submit' || type === 'button' || type === 'reset') return scrub(((el as HTMLInputElement).value || '').slice(0, 64)) || undefined
    return undefined
  }
  if (tag === 'textarea' || tag === 'select' || (el as HTMLElement).isContentEditable) return undefined
  const t = shortText(el)
  return t ? scrub(t) : undefined
}

/** aria-label, title or alt, scrubbed; hidden at level `text`, inside masks, and off controls at `controls`. */
export function labelFor(el: Element, level: MaskLevel): string | undefined {
  if (level === 'text' || closest(el, MASKED) || (level === 'controls' && !closest(el, CONTROLS))) return undefined
  const l = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt')
  return l ? scrub(l.slice(0, 64)) : undefined
}

/** closest() that also looks past open shadow roots and out of same-origin frames: a mask on a shadow host covers its
 *  shadow tree, one around an <iframe> its document. */
function deep(el: Element | null, sel: string): Element | null {
  for (let e = el; e; ) {
    const m = closest(e, sel)
    if (m) return m
    const r = (e.getRootNode ? e.getRootNode() : null) as { host?: Element; defaultView?: Window | null } | null
    try {
      e = r ? r.host || (r.defaultView && r.defaultView.frameElement) || null : null
    } catch (x) {
      e = null // a cross-origin parent
    }
  }
  return null
}

/** Typed text that isn't an input value: a contenteditable region (rich-text editors, chat boxes) or a designMode
 *  document. The attribute, not isContentEditable, so a hidden editor counts and nothing forces a style recalc. */
const typed = (el: Element | null): boolean =>
  !!el && (!!deep(el, '[contenteditable]:not([contenteditable=false])') || el.ownerDocument.designMode === 'on')

/** rrweb `maskTextFn` for a level: every text node passes through it (maskTextSelector '*'). Typed text in an editor
 *  is masked like an input value: at every level but `off`. What stays is scrubbed: at `off` only of secrets and
 *  card-like numbers (scrubSecrets: the page as people see it, emails and phone numbers included), else of all PII. */
export function maskTextFn(level: MaskLevel, extraMask: string): (text: string, el: HTMLElement | null) => string {
  const masked = MASKED + extraMask
  return (text, el) => {
    if (!text || !text.trim()) return text
    if (level === 'text' || deep(el, masked) || (level !== 'off' && typed(el))) return stars(text)
    if (level === 'controls' && !deep(el, CONTROLS)) return stars(text)
    return level === 'off' ? scrubSecrets(text) : scrub(text)
  }
}

/** A built asset's file name: words, then a hex content hash, then an extension
 *  (`wave.a9a981030fa052f3d366b65f41052068.webp` from Expo, `christmas-in-london-614a30287eb2.webp`). The hash only
 *  looks like a token or a phone number. Each word stays under 24 characters, so a token can't hide as one. */
const HASHED = /^((?:[a-z\d]{1,23}[-_.])+)[\da-f]{8,64}\.[a-z\d]{2,5}$/i

/** A resource URL's path segment: kept when it is a built asset's name (with a word that isn't hex, so not a UUID,
 *  and words that scrub leaves alone), otherwise redacted like a page URL's. */
function assetSeg(x: string): string {
  const m = HASHED.exec(x)
  return m && /[g-z]/i.test(m[1]!) && scrub(m[1]!) === m[1] ? x : seg(x)
}

/** A path segment of an image the site marked public (`replay.publicImages`): kept when it is only letters, digits,
 *  `_` and `-` (a place's photo, `/places/ChIJ…/photos/AV-0GL…`), with no API key (scrub.ts KEYS, anywhere in it) and
 *  no 9 digits once `-` and `_` are dropped (a phone, card, SSN or IBAN, alone or inside an id). Those characters
 *  can't hold an email or a JWT. Any other segment (a file name, an escape) is treated as on any image. */
function publicSeg(x: string): string {
  return /^[\w-]+$/.test(x) ? (/\d{9}/.test(x.replace(/[-_]/g, '')) || new RegExp(KEYS.source.slice(2)).test(x) ? ':redacted' : x) : assetSeg(x)
}

/** `replay.publicImages` as a test of an image URL: at most 20 path patterns from the page's own code (remote config
 *  can't loosen masking), on the page's own origin only. `*` is one path segment, `**` any depth. Undefined when there
 *  are none. */
export function publicPaths(list: unknown, origin: string): ((u: URL) => boolean) | undefined {
  if (!Array.isArray(list)) return undefined
  const res: RegExp[] = []
  for (const g of list.slice(0, 20)) {
    if (typeof g == 'string' && g[0] == '/' && g.length <= 200)
      res.push(new RegExp('^' + (origin + g).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*\*?/g, (m) => (m[1] ? '.*' : '[^/]*')) + '$'))
  }
  return res.length ? (u) => res.some((r) => r.test(u.origin + u.pathname)) : undefined
}

/** Inlined image bytes per page load (`used`, each URL charged once, across restarts; ≤ 2.5% of replay.ts's 20 MB page
 *  budget), at most `one` bytes for one image and `event` bytes of inlined images in one event (a full snapshot or a
 *  mutation; repeats count), so a heavy page's snapshot stays well under ingest's 2 MB. `seen`: each URL's result, a
 *  failure included, so one URL is encoded at most once a page load. */
export const INLINE = { max: 512 * 1024, one: 16 * 1024, event: 256 * 1024, used: 0, seen: new Map<string, string>() }

/** A loaded image's pixels as a WebP data URL (PNG where the browser can't encode WebP), drawn at most 128 px on the
 *  long side and at most twice its rendered size, once per URL; '' when the page budget is spent, the image is over
 *  2 megapixels (no big synchronous decode inside a snapshot), can't be read (a cross-origin redirect taints the
 *  canvas) or comes out over 16 KB. */
function pixels(img: HTMLImageElement): string {
  const u = img.currentSrc
  let d = INLINE.seen.get(u)
  if (d !== undefined) return d
  if (INLINE.used >= INLINE.max) return ''
  const w = img.naturalWidth
  const h = img.naturalHeight
  const s = Math.min(1, 128 / Math.max(w, h), (2 * Math.max(img.width, img.height) || 128) / Math.max(w, h))
  d = ''
  if (w * h <= 2e6)
    try {
      const c = img.ownerDocument.createElement('canvas')
      c.width = Math.ceil(w * s)
      c.height = Math.ceil(h * s)
      c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height)
      d = c.toDataURL('image/webp', 0.8)
      if (!/^data:image\/(webp|png);base64,/.test(d) || d.length > INLINE.one) d = ''
    } catch (e) {
      d = '' // tainted or no 2D canvas: the URL stays (no report: a cross-origin image is expected, not a fault)
    }
  if (INLINE.used + d.length > INLINE.max) d = ''
  INLINE.used += d.length
  if (INLINE.seen.size > 500) INLINE.seen.clear()
  INLINE.seen.set(u, d)
  return d
}

/** An inliner: the image's data URL or '', with `n` the inlined bytes of the event being masked (replay.ts counts
 *  them in its size estimate and zeroes `n` after each event). */
export type Inliner = ((el: Element | null) => string) & { n: number }

/** `replay.inlineImages` (default off): for an `<img>` on the page's own origin whose path matches one of the page's
 *  patterns (publicPaths: the page's code only, never remote config), its pixels as a small data URL (pixels) once it
 *  has loaded, so the player shows an image only the visitor's login can load. Never at the `text` level, inside a
 *  masked or blocked region, in typed content, in a frame or with a `crossorigin` attribute (a CORS redirect could
 *  draw another origin's image); a page's own `data:` or `blob:` image (an upload preview) never matches, since only
 *  an http(s) URL on the origin can. The URL checked is the src set (a mutation comes before the load), then at load
 *  the one loaded. Returns the data URL now, or '' and, when the image is still loading, hands it to `late` once it
 *  has, if `live()` still says the recorder runs. */
export function inliner(
  list: unknown,
  level: MaskLevel,
  extraMask: string,
  extraBlock: string,
  late: (img: HTMLImageElement, d: string) => void,
  live: () => boolean,
): Inliner | undefined {
  const ok = publicPaths(list, location.origin)
  if (!ok || level === 'text') return undefined
  const hide = MASKED + extraMask + ',' + BLOCKED + extraBlock
  const wait = new WeakSet<Element>()
  const fits = (img: HTMLImageElement, u: string): boolean => {
    try {
      const up = img.parentElement
      // a <picture>'s <source> would win over the inlined src in the player
      return (
        img.ownerDocument === document &&
        !img.hasAttribute('crossorigin') &&
        !(up && up.tagName === 'PICTURE') &&
        !deep(img, hide) &&
        !typed(img) &&
        ok(new URL(u))
      )
    } catch (e) {
      return false
    }
  }
  /** Within the event's share: `d`, counted, or ''. */
  const take = (d: string): string => {
    if (!d || inl.n + d.length > INLINE.event) return ''
    inl.n += d.length
    return d
  }
  const inl = ((el) => {
    const img = el as HTMLImageElement
    if (!el || el.tagName !== 'IMG' || !fits(img, img.src || img.currentSrc)) return ''
    if (img.complete && img.naturalWidth) return fits(img, img.currentSrc) ? take(pixels(img)) : ''
    if (!wait.has(img)) {
      wait.add(img)
      img.addEventListener(
        'load',
        () => {
          wait.delete(img)
          const d = live() && fits(img, img.currentSrc) ? pixels(img) : ''
          if (d) late(img, d)
        },
        { once: true },
      )
    }
    return ''
  }) as Inliner
  inl.n = 0
  return inl
}

/** A resource URL (img src): unchanged unless it carries PII; then the path is redacted segment by segment (a built
 *  asset's name kept) and each query value scrubbed, so most images still load in the player. `pub` says whether the
 *  URL is one the site marked public (`replay.publicImages`): there long ids stay in the path. */
export function scrubUrl(href: string, pub?: (u: URL) => boolean): string {
  if (scrub(href) === href) return href
  try {
    const u = new URL(href, location.href)
    let q = ''
    u.searchParams.forEach((v, k) => {
      q += (q ? '&' : '?') + encodeURIComponent(k) + '=' + encodeURIComponent(scrub(v))
    })
    return u.origin + u.pathname.split('/').map(pub && pub(u) ? publicSeg : assetSeg).join('/') + q
  } catch (e) {
    return scrub(href) // not a URL: scrub it as text
  }
}

/** Attributes that are links: query values masked and the path redacted, like page URLs. `rr_src` is where rrweb
 *  keeps a cross-origin iframe's src (the player doesn't load it). */
const LINK_ATTR = /^(href|action|formaction|cite|ping|xlink:href|rr_src)$/
/** Attributes that load a resource: emails and tokens scrubbed, the rest kept so images still load in the player. */
const SRC_ATTR = /^(src|srcset|poster|background|data)$/
/** Attributes that are visible or spoken text: masked like text nodes at the level. */
const TEXT_ATTR = /^(title|alt|placeholder|label|value|summary|abbr|aria-label|aria-description|aria-valuetext|aria-placeholder|aria-roledescription|aria-braillelabel|aria-brailleroledescription)$/
/** Dropped: inline handlers, a CSP nonce, and an iframe's inline HTML (rrweb records the frame's DOM, masked). */
const DROP_ATTR = /^(on|nonce$|srcdoc$)/
/** A base64 `data:` URI over 32 KB, emptied (`data:,`) in an inlined stylesheet over 1 MB. A browser extension's shadow
 *  root (the Readwise highlighter: 3 MB of fonts and images) made full snapshots of any page about 2 MB gzipped, at
 *  ingest's cap of 2 MB as sent. Past the cap the snapshot is refused and the page can't play. */
const BIG_DATA = /data:[\w/+.-]+;base64,[\w+/=]{32768,}/g

/** A data-* value that only styles the page (Radix and Headless UI states, themes): one short lowercase word. */
const UI_WORD = /^[a-z][a-z-]{0,15}$/

/** A form field whose `value` attribute is (or mirrors) what was typed; button labels and checkbox values are not. */
const field = (el: Element | null): boolean =>
  !el || (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !/^(submit|button|reset|image|checkbox|radio)$/i.test(el.getAttribute('type') || ''))

/** rrweb records attribute values verbatim (rrweb 2 has no attribute hook), so the replay chunk passes every
 *  serialized element's attributes through this: inline handlers, nonces and srcdoc dropped, links masked like page
 *  URLs, resource URLs scrubbed, field values masked like inputs (rrweb's maskAllInputs skips type=hidden), meta
 *  content masked (CSRF tokens, keys), data-* and label-like text masked like text nodes. `el` is the live element
 *  when rrweb's mirror has it; `mut` marks an attribute mutation, where null means "removed". `inl` (inliner) gives an
 *  image's pixels for its src, its srcset then dropped. */
export function maskAttrsFn(
  level: MaskLevel,
  extraMask: string,
  pub?: (u: URL) => boolean,
  inl?: Inliner,
): (a: Record<string, unknown>, el: Element | null, mut: boolean) => void {
  const text = maskTextFn(level, extraMask)
  const input = inputFn(level, extraMask)
  const masked = MASKED + extraMask
  // public images: an <img>'s src, or a srcset (only <img> and <picture>'s <source> have one), outside every masked
  // region, below `text`; never a frame's, a video's or an object's
  const pubOf = (el: Element | null, n: string): typeof pub =>
    pub && level !== 'text' && el && (n === 'srcset' || (n === 'src' && el.tagName === 'IMG')) && !deep(el, masked) ? pub : undefined
  return (a, el, mut) => {
    const d = inl && (a.src || a.srcset) ? inl(el) : ''
    for (const k in a) {
      const v = a[k]
      if (typeof v !== 'string' || !v) continue // a removal, a style diff, or empty
      const n = k.toLowerCase()
      if (n === '_csstext') {
        const css = styleText(el, v) || v // a <style>'s own text when CSSOM wrote a var() shorthand back empty (css.ts)
        a[k] = css.length > 1e6 ? css.replace(BIG_DATA, 'data:,') : css
      } else if (DROP_ATTR.test(n)) {
        if (mut) a[k] = null
        else delete a[k]
      } else if (n === 'value' && field(el)) a[k] = input(v, el as HTMLElement | null)
      else if (n === 'content') a[k] = el && /^(viewport|theme-color|color-scheme)$/i.test(el.getAttribute('name') || '') ? v : stars(v)
      else if (LINK_ATTR.test(n)) {
        const scheme = /^\s*([a-z][\w+.-]*):/i.exec(v)
        const sc = scheme ? scheme[1]!.toLowerCase() : ''
        // a fragment on its own (an SVG <use href="#icon">, an in-page anchor) points into the page: kept as is
        a[k] = /^#[\w-]{1,100}$/.test(v) && scrub(v) === v ? v : sc === 'javascript' ? '#' : sc && sc !== 'http' && sc !== 'https' ? sc + ':*' : maskUrl(v).url || '#'
      } else if (SRC_ATTR.test(n)) {
        const p = pubOf(el, n)
        a[k] = /^\s*(blob|data):/i.test(v) ? '' : n === 'srcset' ? v.replace(/[^\s,]+/g, (u) => scrubUrl(u, p)) : scrubUrl(v, p)
      }
      else if (n.indexOf('data-') === 0) a[k] = level === 'text' || deep(el, masked) ? stars(v) : UI_WORD.test(v) ? v : text(v, el as HTMLElement | null)
      else if (TEXT_ATTR.test(n)) a[k] = text(v, el as HTMLElement | null)
    }
    if (d) {
      a.src = d
      if (a.srcset) mut ? (a.srcset = null) : delete a.srcset
    }
  }
}

/** rrweb `maskInputFn` for a level: fields kept out get a fixed placeholder (no length): secrets at every level, email
 *  and phone fields too at every level but `off`. Other values are '*' of the same length, except at `off`, where
 *  they stay as typed (scrubbed of secrets like text) unless a masked element holds them or the element isn't known. */
export function inputFn(level: MaskLevel, extraMask: string): (text: string, el: HTMLElement | null) => string {
  const open = level === 'off' && MASKED + extraMask
  return (text, el) =>
    (open ? isSecret(el) : isSensitive(el)) ? '********' : open && el && !deep(el, open) ? scrubSecrets(text) : text && '*'.repeat(text.length)
}


/** Keeps only selectors this browser can parse (an invalid one would throw inside rrweb). */
export function validSelectors(list: unknown, doc?: Document): string {
  if (!Array.isArray(list)) return ''
  let out = ''
  for (const s of list.slice(0, 50)) {
    if (typeof s !== 'string' || !s || s.length > 200) continue
    try {
      ;(doc || document).querySelector(s)
      out += ',' + s
    } catch (e) {
      continue // skip a selector this engine can't parse
    }
  }
  return out
}

export interface ReplayMaskOptions {
  maskAllInputs: true
  maskInputFn: (text: string, el: HTMLElement) => string
  maskTextSelector: string
  maskTextFn: (text: string, el: HTMLElement | null) => string
  blockSelector: string
  ignoreSelector: string
  slimDOMOptions: 'all'
  inlineStylesheet: true
  inlineImages: false
  collectFonts: false
  recordCanvas: false
  recordCrossOriginIframes: false
  recordAfter: 'DOMContentLoaded'
  sampling: { mousemove: number; scroll: number; media: number; input: 'last' }
}

/** rrweb record options for a masking level. Extra selectors are pre-validated, comma-prefixed strings. */
export function replayOptions(level: MaskLevel, extraMask = '', extraBlock = ''): ReplayMaskOptions {
  const ignored = level === 'off' ? SECRET : SENSITIVE
  return {
    maskAllInputs: true, // every value goes through maskInputFn, which keeps them at `off`
    maskInputFn: inputFn(level, extraMask),
    maskTextSelector: '*',
    maskTextFn: maskTextFn(level, extraMask),
    blockSelector: BLOCKED + (level === 'text' ? BLOCKED_TEXT : '') + extraBlock,
    // rrweb throws on a selector the engine can't parse; without the `i` flag, input events still go through
    // maskInputFn, which applies the full rule (looksSensitive). At `off` only secrets are ignored.
    ignoreSelector: canMatchI(document) ? ignored : ignored.replace(/ i\]/g, ']'),
    slimDOMOptions: 'all',
    inlineStylesheet: true,
    inlineImages: false,
    collectFonts: false,
    recordCanvas: false,
    recordCrossOriginIframes: false,
    recordAfter: 'DOMContentLoaded',
    sampling: { mousemove: 50, scroll: 150, media: 800, input: 'last' },
  }
}

/** Short selector: tag + id, or data-ib-name / data-testid, plus up to two classes; at most 3 ancestors. */
export function selector(el: Element): string {
  const parts: string[] = []
  let e: Element | null = el
  for (let i = 0; e && i < 4 && e.nodeType === 1; i++) {
    let p = e.tagName.toLowerCase()
    const id = e.getAttribute('id')
    const name = e.getAttribute('data-ib-name') || e.getAttribute('data-testid')
    if (id && /^[A-Za-z][\w-]{0,40}$/.test(id) && !/\d{4,}/.test(id)) {
      parts.unshift(p + '#' + id)
      break
    }
    if (name) p += `[data-${e.hasAttribute('data-ib-name') ? 'ib-name' : 'testid'}="${name.slice(0, 40)}"]`
    else {
      const cls = (typeof e.className === 'string' ? e.className : '')
        .split(/\s+/)
        .filter((c) => c && c.length < 30 && !/\d{3,}|[:[\]/]/.test(c))
        .slice(0, 2)
      if (cls.length) p += '.' + cls.join('.')
    }
    parts.unshift(p)
    if (e.tagName === 'BODY') break
    e = e.parentElement
  }
  return parts.join('>')
}
