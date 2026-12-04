// Autocapture: clicks with their target, rage clicks, dead clicks, form starts and submits, field
// focus and blur, copy and paste, Enter, Escape and Cmd/Ctrl shortcuts, JS errors, unhandled rejections and CSP
// violations. Never input values, never what was copied or pasted, never a character typed.

import type { MaskLevel, Props, Target } from './protocol'
import { actionable, boxOf, closest } from './dom'
import { isSensitive, labelFor, NO_CAPTURE, selector, shortText, textFor } from './mask'
import { createRage, RAGE_IGNORE } from './rage'
import { maskUrl, scrub } from './scrub'
import { now, report } from './util'

const DEAD_CANDIDATE = 'a[href],button,[role=button],[role=link],input[type=submit],input[type=button],summary'
/** Per page load, each of copies, pastes and keys: past this, no more of that event. */
const KEYS_MAX = 100
const NOT_DEAD = 'a[target=_blank],a[download],a[href^="mailto:"],a[href^="tel:"],a[href^="#"],[disabled],[aria-disabled=true],input,select,textarea,label'

export function errInfo(e: unknown): { type: string; message: string; stack?: string } {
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

export interface AutoCtx {
  level(): MaskLevel
  capture(e: string, p: Props | object, t: number, active?: boolean): void
  /** Autocapture family switches (init options, remote config, kill switch). */
  on(kind: 'clicks' | 'forms' | 'errors'): boolean
  /** Time of the last page change (SPA navigation), for dead clicks. */
  lastNav(): number
}

export interface Auto {
  /** Returns the clicked element's box (read once per click) for the agent signals. A `late` click (buffered by
   *  the core before this chunk loaded) brings the box read at click time and skips the dead-click check. */
  click(e: MouseEvent, t: number, box?: DOMRect | null, late?: boolean): DOMRect | null
  scroll(t: number): void
  selection(t: number): void
  /** A field's focus, blur, or a choice made (select, checkbox, radio). */
  field(el: EventTarget | null, action: 'focus' | 'blur' | 'change', t: number): void
  input(e: Event, t: number): void
  submit(e: Event, t: number): void
  copy(e: ClipboardEvent, t: number): void
  paste(e: ClipboardEvent, t: number): void
  key(e: KeyboardEvent, t: number): void
  error(e: ErrorEvent): void
  rejection(e: PromiseRejectionEvent): void
  csp(e: SecurityPolicyViolationEvent): void
  /** The page hid, or left (it hides as it goes): a dead-click check still pending for a click before it is dropped
   *  (its timer would fire on the page Back restores from the back/forward cache). */
  hide(t: number): void
}

export function targetOf(el: Element, level: MaskLevel, rect?: DOMRect | null): Target {
  const t: Target = { tag: el.tagName.toLowerCase(), sel: selector(el) }
  const text = textFor(el, level)
  const label = labelFor(el, level)
  const role = el.getAttribute('role')
  const name = el.getAttribute('data-ib-name')
  if (text) t.text = text
  if (label) t.label = label
  if (role) t.role = role.slice(0, 20)
  if (name) t.name = name.slice(0, 64)
  const href = el.tagName === 'A' ? el.getAttribute('href') : null
  if (href && !/^\s*javascript:/i.test(href)) t.href = maskUrl(href).url.slice(0, 300)
  if (rect) t.rect = [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)]
  return t
}

function formInfo(f: HTMLFormElement): { form?: string; action?: string; fields: number; types: string[] } {
  const types: string[] = []
  let fields = 0
  const els = f.elements
  for (let i = 0; i < els.length && i < 200; i++) {
    const e = els[i] as HTMLInputElement
    const tag = e.tagName.toLowerCase()
    if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') continue
    const type = tag === 'input' ? (e.getAttribute('type') || 'text').toLowerCase() : tag
    if (type === 'hidden' || type === 'submit' || type === 'button') continue
    fields++
    if (types.indexOf(type) < 0) types.push(type)
  }
  const o: { form?: string; action?: string; fields: number; types: string[] } = { fields, types }
  const id = f.getAttribute('id') || f.getAttribute('name')
  if (id) o.form = scrub(id.slice(0, 64))
  const action = f.getAttribute('action')
  if (action) o.action = maskUrl(action).path.slice(0, 200)
  return o
}

function fieldLabel(el: Element, level: MaskLevel): string | undefined {
  if (level === 'text') return undefined
  const aria = el.getAttribute('aria-label')
  if (aria) return scrub(aria.slice(0, 64))
  const labels = (el as HTMLInputElement).labels
  if (labels && labels[0]) {
    const t = shortText(labels[0])
    if (t) return scrub(t)
  }
  return undefined
}

export function createAuto(ctx: AutoCtx): Auto {
  const rage = createRage()
  let lastMut = 0
  let lastScroll = 0
  let lastSel = 0
  let lastHide = -1
  // a tap on a label: the control the browser clicks right after it (one tap, two click events)
  let echoOf: Element | null = null
  let echoT = 0
  let mo: MutationObserver | null = null
  const started = new WeakSet<HTMLFormElement>()
  const seen: Record<string, number> = {}
  let errors = 0
  let scriptErrors = 0
  let copies = 0
  let pastes = 0
  let keys = 0

  function watchMutations(): void {
    if (mo || typeof MutationObserver === 'undefined') return
    mo = new MutationObserver(() => {
      lastMut = now() // O(1): the dead-click check only needs the time of the last change
    })
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true })
  }

  function err(kind: 'js' | 'promise' | 'csp', type: string, message: string, source?: string, stack?: string): void {
    if (!ctx.on('errors') || errors >= 20) return
    if (message === 'Script error.' || message === 'Script error') {
      // cross-origin scripts hide their errors: count them, send the first only
      if (scriptErrors++ > 0) return
    }
    const k = kind + type + message + (source || '')
    seen[k] = (seen[k] || 0) + 1
    if (seen[k]! > 5) return
    errors++
    const p: { kind: string; type: string; message: string; source?: string; stack?: string; n?: number } = {
      kind,
      type: type.slice(0, 64),
      message: scrub(message).slice(0, 500),
    }
    if (source) p.source = maskUrl(source).path.slice(0, 200)
    if (stack) p.stack = scrub(stack).slice(0, 2048)
    if (seen[k]! > 1) p.n = seen[k]
    ctx.capture('$error', p, now(), false) // passive: a page's timer can throw with nobody there
  }

  /** A field's type, label and name, never a value; a rich editor (contenteditable) is `editor`. Null for anything
   *  else, a hidden or button input, or one inside a no-capture region. */
  function fieldOf(el: Element | null): { type: string; label?: string; name?: string; sensitive?: true } | null {
    if (!el || closest(el, NO_CAPTURE)) return null
    const editor = !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)
    if (editor && !(el as HTMLElement).isContentEditable) return null
    const type = editor ? 'editor' : el.tagName === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : el.tagName.toLowerCase()
    if (type === 'hidden' || type === 'submit' || type === 'button') return null
    const fd: { type: string; label?: string; name?: string; sensitive?: true } = { type }
    const label = fieldLabel(el, ctx.level())
    const name = el.getAttribute('name')
    if (label) fd.label = label
    if (name) fd.name = scrub(name.slice(0, 40))
    if (isSensitive(el)) fd.sensitive = true
    return fd
  }

  /** A field's focus, blur, or a choice made (select, checkbox, radio): its type, label and name, never a value. */
  function field(target: EventTarget | null, action: 'focus' | 'blur' | 'change', t: number): void {
    const el = target as Element | null
    if (!ctx.on('forms') || !el || !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) return
    const fd = fieldOf(el)
    if (fd) ctx.capture('$field', { action, field: fd }, t)
  }

  return {
    click(e, t, box, late) {
      const el = actionable(e.target)
      if (!el) return null
      const rect = late ? box || null : boxOf(el)
      // a label's click on its control (a label-wrapped radio or checkbox): the same tap, already sent, so it is no
      // second click and never a step toward a rage click (two taps on a chip read as a rage click)
      if (e.target === echoOf && t - echoT < 100) return (echoOf = null), rect
      const lb = closest(e.target as Element, 'label') as HTMLLabelElement | null
      echoOf = lb && lb.control !== e.target ? lb.control : null
      echoT = t
      if (!ctx.on('clicks') || closest(el, NO_CAPTURE)) return rect
      const level = ctx.level()
      const target = targetOf(el, level, rect)
      const x = Math.round(e.clientX)
      const y = Math.round(e.clientY)
      ctx.capture('$click', { x, y, target }, t)
      const n = rage(t, x, y)
      const sel = typeof getSelection === 'function' ? getSelection() : null
      if (n && !RAGE_IGNORE.test(target.text || '') && !closest(el, '[data-ib-no-rage]') && !(sel && sel.toString()))
        ctx.capture('$rage_click', { n, x, y, target }, t)
      if (!late && closest(el, DEAD_CANDIDATE) && !closest(el, NOT_DEAD)) {
        watchMutations()
        setTimeout(() => {
          try {
            // (a page that hid or left since, then came back from the back/forward cache, was never seen doing nothing)
            if (lastMut < t && lastScroll < t && lastSel < t && lastHide < t && ctx.lastNav() < t && document.visibilityState === 'visible')
              ctx.capture('$dead_click', { target }, t)
          } catch (x) {
            report('dead_click', x)
          }
        }, 2500)
      }
      return rect
    },
    scroll(t) {
      lastScroll = t
    },
    hide(t) {
      lastHide = t
    },
    selection(t) {
      lastSel = t
    },
    field,
    input(e, t) {
      const el = e.target as HTMLInputElement | null
      // a choice made (select, checkbox, radio): which control, never what was chosen
      // (a select's type is select-one or select-multiple)
      if (el && /^(select|checkbox|radio)/.test(el.type)) field(el, 'change', t)
      const f = el && el.form
      if (!ctx.on('forms') || !f || started.has(f) || closest(f, NO_CAPTURE)) return
      started.add(f)
      ctx.capture('$form_start', formInfo(f), t)
    },
    copy(e, t) {
      if (!ctx.on('clicks') || copies >= KEYS_MAX) return
      const tg = e.target as Element | null
      const inField = !!tg && /^(INPUT|TEXTAREA)$/.test(tg.tagName)
      if (inField && isSensitive(tg)) return
      const sel = typeof getSelection === 'function' ? getSelection() : null
      const at = sel && sel.anchorNode ? (sel.anchorNode.nodeType === 1 ? (sel.anchorNode as Element) : sel.anchorNode.parentElement) : null
      const el = inField ? tg : at || tg
      if (!el || closest(el, NO_CAPTURE)) return
      const f = el as HTMLInputElement
      // a field's selection is in the field; the document's is the page's text (only its length is read)
      const chars = inField ? Math.abs((f.selectionEnd || 0) - (f.selectionStart || 0)) : sel ? sel.toString().length : 0
      copies++
      // where, never what: the element holding the selection is often the very text copied (a code, an address), so
      // its text and label stay home
      const target: Target = { tag: el.tagName.toLowerCase(), sel: selector(el) }
      const name = el.getAttribute('data-ib-name')
      if (name) target.name = name.slice(0, 64)
      const p: { target: Target; chars: number; cut?: true } = { target, chars }
      if (e.type === 'cut') p.cut = true
      ctx.capture('$copy', p, t)
    },
    paste(e, t) {
      if (!ctx.on('forms') || pastes >= KEYS_MAX) return
      const fd = fieldOf(e.target as Element | null)
      if (!fd || fd.sensitive) return
      pastes++
      ctx.capture('$paste', { field: fd }, t)
    },
    key(e, t) {
      // isComposing / 229: the Enter that confirms an IME's text, not the visitor's
      if (!ctx.on('clicks') || e.repeat || e.isComposing || e.keyCode === 229 || keys >= KEYS_MAX || !e.key) return
      const k = e.key
      // AltGr types characters with Ctrl and Alt held (Windows): never a shortcut
      const alt = e.altKey || (typeof e.getModifierState === 'function' && e.getModifierState('AltGraph'))
      const cmd = (e.metaKey || e.ctrlKey) && !alt
      const named = k === 'Enter' || k === 'Escape'
      // a shortcut: Cmd or Ctrl with a printable key, but not copy, paste or cut (their own events)
      if (!named && !(cmd && /^[\x21-\x7e]$/.test(k) && !/^[cvx]$/i.test(k))) return
      const el = e.target as Element | null
      if (el && (isSensitive(el) || closest(el, NO_CAPTURE))) return
      keys++
      const mods = (e.metaKey ? 'meta+' : '') + (e.ctrlKey ? 'ctrl+' : '') + (e.shiftKey && (cmd || named) ? 'shift+' : '')
      const p: { key: string; field?: { type: string; label?: string; name?: string } } = { key: mods + k.toLowerCase() }
      const fd = fieldOf(el)
      if (fd) p.field = fd
      ctx.capture('$key', p, t)
    },
    submit(e, t) {
      const f = e.target as HTMLFormElement | null
      if (!ctx.on('forms') || !f || f.tagName !== 'FORM' || closest(f, NO_CAPTURE)) return
      ctx.capture('$form_submit', formInfo(f), t)
    },
    error(e) {
      const i = e.error ? errInfo(e.error) : { type: 'Error', message: e.message || 'unknown', stack: undefined }
      err('js', i.type, e.message || i.message, e.filename, i.stack)
    },
    rejection(e) {
      const i = errInfo(e.reason)
      err('promise', i.type, i.message, undefined, i.stack)
    },
    csp(e) {
      err('csp', e.effectiveDirective || e.violatedDirective || 'csp', 'blocked ' + (e.blockedURI ? maskUrl(e.blockedURI).url : 'inline'), e.sourceFile)
    },
  }
}
