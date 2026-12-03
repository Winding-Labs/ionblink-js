// Masking: one module decides what text and which fields may leave the browser,
// for autocapture and for replay. Input values are never read here except a submit button's own label.

import type { MaskLevel } from './protocol'
import { closest } from './dom'
import { styleText } from './css'
import { KEYS, maskUrl, scrub, seg } from './scrub'

export { closest }

// substrings of name/id (case-insensitive); 'pin' only as the whole name, since it hides inside 'shipping'
const NAME_TOKENS = ['pass', 'pwd', 'card', 'ccnum', 'cc-num', 'cvc', 'cvv', 'iban', 'ssn', 'otp', 'secret', 'token', 'email', 'phone']

/** Fields that are never captured at any level: no value, no length, no key timing (rrweb `ignoreSelector`).
 *  `data-rr-is-password`: rrweb's mark on a password field a "show password" toggle turned into text. */
export const SENSITIVE =
  'input[type=password],input[data-rr-is-password],input[type=email],input[type=tel],input[type=hidden],' +
  '[autocomplete^=cc-],[autocomplete=one-time-code],[autocomplete=current-password],[autocomplete=new-password],' +
  '[autocomplete=email],[autocomplete=tel],input[name=pin i],input[id=pin i],textarea[name=pin i],' +
  NAME_TOKENS.map((t) => `input[name*=${t} i],input[id*=${t} i],textarea[name*=${t} i]`).join(',')

const SENSITIVE_RE = /pass|pwd|card|cc-?num|cvc|cvv|iban|ssn|otp|secret|token|email|phone|^pin$/i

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

/** Always blocked in replay: marked elements (ours and PostHog's), file inputs, and upload previews (`blob:` and
 *  `data:` images). */
export const BLOCKED =
  '[data-ib-block],.ib-block,.ph-no-capture,[data-testid=ph-no-capture],input[type=file],' +
  'img[src^="blob:"],img[src^="data:"],img[srcset*="blob:"],img[srcset*="data:"],source[srcset*="blob:"],source[srcset*="data:"],' +
  'video[src^="blob:"],image[href^="data:"],image[href^="blob:"]'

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

/** True for fields that must never be captured. Matches SENSITIVE, or the same rule without selectors in an engine
 *  that can't parse the selector `i` flag. */
export function isSensitive(el: Element | null): boolean {
  if (!el || !el.tagName) return false
  return canMatchI(el.ownerDocument) ? el.matches(SENSITIVE) : looksSensitive(el)
}

/** The same rule as SENSITIVE without selectors (kept in step by a test). */
export function looksSensitive(el: Element): boolean {
  const tag = el.tagName.toLowerCase()
  if (tag !== 'input' && tag !== 'textarea') return false
  const type = attr(el, 'type')
  const ac = attr(el, 'autocomplete')
  const named = (n: string): boolean => SENSITIVE_RE.test(attr(el, n)) && (tag === 'input' || n === 'name')
  return (
    (tag === 'input' && (['password', 'email', 'tel', 'hidden'].indexOf(type) >= 0 || el.hasAttribute('data-rr-is-password'))) ||
    ac.indexOf('cc-') === 0 ||
    ['one-time-code', 'current-password', 'new-password', 'email', 'tel'].indexOf(ac) >= 0 ||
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
    if (p && !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName)) out += ' ' + n.nodeValue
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
 *  is masked like an input value: at every level but `off`. */
export function maskTextFn(level: MaskLevel, extraMask: string): (text: string, el: HTMLElement | null) => string {
  const masked = MASKED + extraMask
  return (text, el) => {
    if (!text || !text.trim()) return text
    if (level === 'text' || deep(el, masked) || (level !== 'off' && typed(el))) return stars(text)
    if (level === 'controls' && !deep(el, CONTROLS)) return stars(text)
    return scrub(text)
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
 *  when rrweb's mirror has it; `mut` marks an attribute mutation, where null means "removed". */
export function maskAttrsFn(level: MaskLevel, extraMask: string, pub?: (u: URL) => boolean): (a: Record<string, unknown>, el: Element | null, mut: boolean) => void {
  const text = maskTextFn(level, extraMask)
  const input = inputFn(level, extraMask)
  const masked = MASKED + extraMask
  // public images: an <img>'s src, or a srcset (only <img> and <picture>'s <source> have one), outside every masked
  // region, below `text`; never a frame's, a video's or an object's
  const pubOf = (el: Element | null, n: string): typeof pub =>
    pub && level !== 'text' && el && (n === 'srcset' || (n === 'src' && el.tagName === 'IMG')) && !deep(el, masked) ? pub : undefined
  return (a, el, mut) => {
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
  }
}

/** rrweb `maskInputFn` for a level: sensitive fields get a fixed placeholder (no length). Other values are '*' of the
 *  same length, except at `off`, where they stay (scrubbed like text) unless a masked element holds them or the element
 *  isn't known. */
export function inputFn(level: MaskLevel, extraMask: string): (text: string, el: HTMLElement | null) => string {
  const open = level === 'off' && MASKED + extraMask
  return (text, el) => (isSensitive(el) ? '********' : open && el && !deep(el, open) ? scrub(text) : text && '*'.repeat(text.length))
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
  return {
    maskAllInputs: true, // every value goes through maskInputFn, which keeps them at `off`
    maskInputFn: inputFn(level, extraMask),
    maskTextSelector: '*',
    maskTextFn: maskTextFn(level, extraMask),
    blockSelector: BLOCKED + (level === 'text' ? BLOCKED_TEXT : '') + extraBlock,
    // rrweb throws on a selector the engine can't parse; without the `i` flag, input events still go through
    // maskInputFn, which applies the full rule (looksSensitive)
    ignoreSelector: canMatchI(document) ? SENSITIVE : SENSITIVE.replace(/ i\]/g, ']'),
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
