// Masking never leaks a password, an email or a card number: not in autocapture, not in replay, not even a length.
import { afterEach, describe, expect, test } from 'bun:test'
import { BLOCKED, extensionUi, INLINE, inliner, isSensitive, labelFor, looksSensitive, inputFn, maskAttrsFn, maskTextFn, publicPaths, replayOptions, SECRET, SENSITIVE, textFor } from '../src/mask'
import { SENSITIVE_CASES } from './cases'
import { createAuto } from '../src/auto'
import { start as startReplay } from '../src/replay'
import type { MaskLevel, RrwebEvent } from '../src/protocol'

const SECRETS = ['hunter2-Secret!', 'jane.doe@example.com', '4242424242424242', '4242 4242 4242 4242', '+1 415 555 0134', '123456']
/** What a replay at `off` keeps out of form()'s fields: SECRETS but the email and phone number. */
const OFF_SECRETS = ['hunter2-Secret!', '4242424242424242', '4242 4242 4242 4242', '123456']

afterEach(() => {
  document.body.innerHTML = ''
})

function form(): HTMLFormElement {
  document.body.innerHTML = `
    <form id="checkout" action="/pay?token=abc">
      <label for="em">Email</label><input id="em" name="email" type="email" value="jane.doe@example.com">
      <input name="password" type="password" value="hunter2-Secret!">
      <input name="cc" autocomplete="cc-number" value="4242424242424242">
      <input name="cardNumber" value="4242 4242 4242 4242">
      <input name="mobile" type="tel" value="+1 415 555 0134">
      <input name="code" autocomplete="one-time-code" value="123456">
      <input name="first_name" value="Jane">
      <input name="shipping_address" value="1 Main St">
      <textarea name="notes">call me at jane.doe@example.com</textarea>
      <button type="submit">Pay now</button>
    </form>
    <p class="bio">Contact jane.doe@example.com or 4242 4242 4242 4242</p>
    <button id="who">jane.doe@example.com</button>`
  return document.getElementById('checkout') as HTMLFormElement
}

describe('sensitive fields', () => {
  test('password, email, tel, card, one-time code and name-token fields are sensitive', () => {
    form()
    const q = (s: string) => document.querySelector(s)!
    for (const s of ['[name=email]', '[name=password]', '[name=cc]', '[name=cardNumber]', '[name=mobile]', '[name=code]'])
      expect(isSensitive(q(s))).toBe(true)
    expect(isSensitive(q('[name=first_name]'))).toBe(false)
    expect(isSensitive(q('[name=shipping_address]'))).toBe(false) // 'pin' inside 'shipping' is not a PIN
  })

  // the same cases run against SENSITIVE in real Chrome (demo/verify.ts): happy-dom can't parse the selector `i` flag
  test('the no-selector rule', () => {
    for (const [html, want, secret] of SENSITIVE_CASES) {
      document.body.innerHTML = html
      const el = document.body.firstElementChild!
      expect([html, looksSensitive(el), looksSensitive(el, false)]).toEqual([html, want, secret])
    }
  })

  test('replay input masking: sensitive fields get a fixed placeholder with no length; others stars', () => {
    form()
    const pw = document.querySelector('[name=password]') as HTMLElement
    const first = document.querySelector('[name=first_name]') as HTMLElement
    const inputs = inputFn('inputs', '')
    expect(inputs('hunter2-Secret!', pw)).toBe('********')
    expect(inputs('x', pw)).toBe('********')
    expect(inputs('Jane', first)).toBe('****')
    expect(inputFn('controls', '')('Jane', first)).toBe('****')
  })

  test('at off, input values stay as typed (secrets scrubbed); secret fields, masked elements and unknown elements do not', () => {
    form()
    const off = inputFn('off', ',.extra')
    const first = document.querySelector('[name=first_name]') as HTMLElement
    expect(off('hunter2-Secret!', document.querySelector('[name=password]') as HTMLElement)).toBe('********')
    expect(off('123456', document.querySelector('[name=code]') as HTMLElement)).toBe('********')
    expect(off('4242424242424242', document.querySelector('[name=cc]') as HTMLElement)).toBe('********')
    expect(off('Jane', first)).toBe('Jane')
    expect(off('jane.doe@example.com', first)).toBe('jane.doe@example.com')
    expect(off('jane.doe@example.com', document.querySelector('[name=email]') as HTMLElement)).toBe('jane.doe@example.com')
    expect(off('+1 415 555 0134', document.querySelector('[name=mobile]') as HTMLElement)).toBe('+1 415 555 0134')
    expect(off('card 4242 4242 4242 4242', first)).toBe('card **** **** **** ****') // a card number typed anywhere
    // every other level keeps email and phone fields out whole
    expect(inputFn('inputs', '')('jane.doe@example.com', document.querySelector('[name=email]') as HTMLElement)).toBe('********')
    expect(off('Jane', null)).toBe('****')
    first.classList.add('extra')
    expect(off('Jane', first)).toBe('****')
    first.classList.remove('extra')
    first.setAttribute('data-ib-mask', '')
    expect(off('Jane', first)).toBe('****')
    const attrs: Record<string, unknown> = { value: '1 Main St' }
    maskAttrsFn('off', '')(attrs, document.querySelector('[name=shipping_address]'), false)
    expect(attrs.value).toBe('1 Main St')
    const card: Record<string, unknown> = { value: '4242 4242 4242 4242' }
    maskAttrsFn('off', '')(card, document.querySelector('[name=cardNumber]'), false)
    expect(card.value).toBe('********')
  })

  test('replay text masking by level', () => {
    form()
    const p = document.querySelector('.bio') as HTMLElement
    const btn = document.querySelector('#who') as HTMLElement
    const inputs = maskTextFn('inputs', '')
    expect(inputs('Contact jane.doe@example.com', p)).toBe('Contact ********************')
    // at off the page reads as people see it: emails and phone numbers stay; card numbers and keys don't
    expect(maskTextFn('off', '')('Contact jane.doe@example.com or +1 (415) 555-0134', p)).toBe('Contact jane.doe@example.com or +1 (415) 555-0134')
    expect(maskTextFn('off', '')('Card 4242 4242 4242 4242', p)).toBe('Card **** **** **** ****')
    expect(maskTextFn('off', '')('key sk_live_abcdefghijkl1234', p)).toBe('key ************************')
    expect(maskTextFn('inputs', '')('Call +1 (415) 555-0134', p)).toBe('Call ** ***** ********')
    const controls = maskTextFn('controls', '')
    expect(controls('Hello there', p)).toBe('***** *****')
    expect(controls('Pay now', document.querySelector('button[type=submit]') as HTMLElement)).toBe('Pay now')
    expect(controls('jane.doe@example.com', btn)).toBe('********************') // control text is still scrubbed
    expect(maskTextFn('text', '')('Pay now', btn)).toBe('*** ***')
  })

  test('typed text in a contenteditable region or a designMode document is masked at every level but off', () => {
    document.body.innerHTML = '<div contenteditable="true"><p id="draft">My diagnosis is X</p><span contenteditable="false" id="chip">@Jane</span></div><p id="plain">Plain</p>'
    const draft = document.getElementById('draft') as HTMLElement
    for (const level of ['inputs', 'controls', 'text'] as MaskLevel[]) expect(maskTextFn(level, '')('My diagnosis is X', draft)).toBe('** ********* ** *')
    expect(maskTextFn('off', '')('My diagnosis is X', draft)).toBe('My diagnosis is X')
    expect(maskTextFn('inputs', '')('@Jane', document.getElementById('chip') as HTMLElement)).toBe('*****') // an island inside the editor
    expect(maskTextFn('inputs', '')('Plain', document.getElementById('plain') as HTMLElement)).toBe('Plain')
    document.designMode = 'on'
    try {
      expect(maskTextFn('inputs', '')('Plain', document.getElementById('plain') as HTMLElement)).toBe('*****')
    } finally {
      document.designMode = 'off'
    }
  })

  test('a mask on a shadow host covers its shadow tree; a control host keeps its label', () => {
    document.body.innerHTML = '<div id="host" data-ib-mask></div><button id="btn"></button><p id="p"></p>'
    const inMask = document.getElementById('host')!.attachShadow({ mode: 'open' })
    inMask.innerHTML = '<span id="s">Jane Doe</span>'
    const inBtn = document.getElementById('btn')!.attachShadow({ mode: 'open' })
    inBtn.innerHTML = '<span id="b">Save</span>'
    const inP = document.getElementById('p')!.attachShadow({ mode: 'open' })
    inP.innerHTML = '<span id="t">Jane Doe</span>'
    const s = inMask.getElementById('s') as HTMLElement
    expect(maskTextFn('inputs', '')('Jane Doe', s)).toBe('**** ***')
    const attrs: Record<string, unknown> = { title: 'Jane Doe', 'data-user': 'Jane Doe' }
    maskAttrsFn('inputs', '')(attrs, s, false)
    expect(attrs).toEqual({ title: '**** ***', 'data-user': '**** ***' })
    expect(maskTextFn('controls', '')('Save', inBtn.getElementById('b') as HTMLElement)).toBe('Save')
    expect(maskTextFn('controls', '')('Jane Doe', inP.getElementById('t') as HTMLElement)).toBe('**** ***')
  })

  test("PostHog's markers hide as ours do: a page that hides something from PostHog hides it here too", () => {
    document.body.innerHTML = `
      <div data-ph-mask><a id="a1">Jane Doe</a></div><div class="ph-mask"><button id="b1">Jane Doe</button></div>
      <div class="ph-sensitive"><span id="s1">Jane Doe</span></div>
      <div class="ph-no-capture" id="nc"><img id="i1" src="https://cdn.example.com/u/jane.jpg"></div>
      <div data-testid="ph-no-capture" id="tid"></div><a id="plain">Pricing</a>`
    const el = (id: string) => document.getElementById(id) as HTMLElement
    // a link or button keeps its label at `controls`, except inside a PostHog mask
    for (const id of ['a1', 'b1', 's1']) expect(maskTextFn('controls', '')('Jane Doe', el(id))).toBe('**** ***')
    expect(maskTextFn('controls', '')('Pricing', el('plain'))).toBe('Pricing')
    expect(textFor(el('a1'), 'controls')).toBeUndefined()
    const block = replayOptions('controls').blockSelector
    for (const id of ['nc', 'tid']) expect(el(id).matches(block)).toBe(true)
    expect(el('plain').matches(block)).toBe(false)
  })

  test('attributes: field values, meta content, data-*, iframe URLs, nonce and srcdoc', () => {
    document.body.innerHTML = `
      <input id="hid" type="hidden" value="x"><input id="txt" value="x"><input id="sub" type="submit" value="x">
      <meta id="csrf" name="_csrf"><meta id="vp" name="viewport">
      <div id="m" data-ib-mask></div><div id="plain"></div><button id="btn"></button><iframe id="fr"></iframe>`
    const at = (level: MaskLevel, id: string, a: Record<string, unknown>) => {
      maskAttrsFn(level, '')(a, document.getElementById(id), false)
      return a
    }
    // rrweb's maskAllInputs leaves type=hidden values as they are (CSRF tokens, ids): never recorded here
    expect(at('inputs', 'hid', { value: 'Zx81kQhiddenv4lue' })).toEqual({ value: '********' })
    expect(at('inputs', 'txt', { value: 'Janet' })).toEqual({ value: '*****' })
    expect(at('inputs', 'sub', { value: 'Pay now' })).toEqual({ value: 'Pay now' }) // a button's label
    expect(at('inputs', 'csrf', { content: 'Bb22springCSRF' })).toEqual({ content: '**************' })
    expect(at('inputs', 'vp', { content: 'width=device-width' })).toEqual({ content: 'width=device-width' })
    // data-*: masked inside masks and at level text, like text off controls at controls; UI states are kept
    expect(at('inputs', 'm', { 'data-name': 'Jane Doe', 'data-state': 'open' })).toEqual({ 'data-name': '**** ***', 'data-state': '****' })
    expect(at('text', 'plain', { 'data-name': 'Jane Doe' })).toEqual({ 'data-name': '**** ***' })
    expect(at('controls', 'plain', { 'data-name': 'Jane Doe', 'data-state': 'open', 'data-theme': 'dark' })).toEqual({ 'data-name': '**** ***', 'data-state': 'open', 'data-theme': 'dark' })
    expect(at('controls', 'btn', { 'data-email': 'jane.doe@example.com' })).toEqual({ 'data-email': '********************' })
    // a cross-origin iframe's src (rrweb keeps it as rr_src) is masked like a link; nonce and srcdoc are dropped
    expect(at('inputs', 'fr', { rr_src: 'https://docs.example.org/sign/abc?token=Qw9secretSIGN', nonce: 'n0nce', srcdoc: '<p>Jane</p>' })).toEqual({
      rr_src: 'https://docs.example.org/sign/abc?token=*',
    })
  })

  test('images under a path the page marked public keep their ids; PII in them is still redacted', () => {
    // production 2026-12-02: Highlights' place photos (/media/places/places/<place id>/photos/<photo ref>) were
    // ':redacted' in every replay, so its trip pages played with empty photo cards; PostHog showed them
    document.body.innerHTML =
      '<img id="i"><picture><source id="s"></picture><iframe id="f"></iframe><video id="v"></video><div data-ib-mask><img id="m"></div><div class="secret"><img id="x"></div>'
    const pub = publicPaths(['/media/places/**', '/pub/*/a.png', 'https://x.com/media/**', 'no-slash', 42], 'https://highlights.ai')
    const at = (id: string, v: string, o: { p?: typeof pub; level?: 'controls' | 'text'; extra?: string } = {}) => {
      const a: Record<string, unknown> = { src: v, srcset: `${v} 330w` }
      maskAttrsFn(o.level || 'controls', o.extra || '', 'p' in o ? o.p : pub)(a, document.getElementById(id), false)
      return a
    }
    const src = (v: string) => at('i', v).src
    const photo = 'https://highlights.ai/media/places/places/ChIJ3biyIABbwokRfKaHDvAE6q0/photos/AV-0GLdOHBJODe1YIMOnrtRNpHasxzMTHN44rTjE47DFIriS-TPPM4PzoAfigSR91?w=330'
    const red = 'https://highlights.ai/media/places/places/:redacted/photos/:redacted?w=330'
    expect(at('i', photo)).toEqual({ src: photo, srcset: `${photo} 330w` })
    expect(at('s', photo).srcset).toBe(`${photo} 330w`) // a <picture> source
    // without the option, on another origin, in a frame or a video, in a masked region or at the `text` level: redacted
    expect(at('i', photo, { p: undefined }).src).toBe(red)
    expect(src(photo.replace('highlights.ai', 'evil.example'))).toBe(red.replace('highlights.ai', 'evil.example'))
    expect(at('f', photo).src).toBe(red)
    expect(at('v', photo).src).toBe(red)
    expect(at('m', photo).src).toBe(red)
    expect(at('x', photo, { extra: ',.secret' }).src).toBe(red)
    expect(at('i', photo, { level: 'text' }).src).toBe(red)
    // `*` is one segment, `**` any depth; the page's own origin only (a full URL is ignored)
    const H = 'https://highlights.ai/'
    expect(src(H + 'pub/AV0GLdOHBJODe1YIMOnrtRNpHasxzMTH/a.png')).toBe(H + 'pub/AV0GLdOHBJODe1YIMOnrtRNpHasxzMTH/a.png')
    expect(src(H + 'pub/q/AV0GLdOHBJODe1YIMOnrtRNpHasxzMTH/a.png')).toBe(H + 'pub/q/:redacted/a.png')
    expect(src('https://x.com/media/AV0GLdOHBJODe1YIMOnrtRNpHasxzMTH/a.png')).toBe('https://x.com/media/:redacted/a.png')
    // inside a public path: emails, keys, JWTs, phone numbers (alone or in an id), escapes and key=value are redacted
    const P = 'https://highlights.ai/media/places/'
    for (const x of [
      'jane.doe@example.com',
      'AKIA0000EXAMPLE0000',
      'sk_live_0000-0000-0000-0000-0000-0000',
      'sk-proj-0000-0000-0000-0000-0000-0000',
      'user_sk-ant-0000-0000-0000-0000-0000',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      '415-555-0134',
      'user_4155550134_AV0GLdOHBJODe1YIMOnrtRNpHasxzMTH',
      'token:Qw9secretSIGNATUREvalue1234567890ab',
      'a%3BQw9secretSIGNATUREvalue1234567890ab',
      'access_token=Qw9secretSIGNATUREvalue1234567890ab',
    ])
      expect(src(P + x + '/a.png')).toBe(P + ':redacted/a.png')
    expect(src(P + 'AV0GLdOHBJODe1YIMOnrtRNpHasxzMTH/a.png?sig=Qw9secretSIGNATUREvalue1234567890ab')).toBe(
      P + 'AV0GLdOHBJODe1YIMOnrtRNpHasxzMTH/a.png?sig=' + '*'.repeat('Qw9secretSIGNATUREvalue1234567890ab'.length),
    )
    expect(publicPaths(['no-slash', 'https://a.com/*', '/*'.repeat(101)], 'https://a.com')).toBeUndefined()
    expect(publicPaths('/media/*', 'https://a.com')).toBeUndefined()
  })

  test("a built asset's hashed name loads in the player; tokens, UUIDs and emails in image paths are still redacted", () => {
    document.body.innerHTML = '<img id="i">'
    const src = (v: string) => {
      const a: Record<string, unknown> = { src: v }
      maskAttrsFn('controls', '')(a, document.getElementById('i'), false)
      return a.src
    }
    for (const kept of [
      'https://cdn.example.com/assets/images/wave.a9a981030fa052f3d366b65f41052068.webp', // Expo
      'https://cdn.example.com/brand/art/mascot-head.5f2c9e1a7b3d4c6e8f0a1b2c3d4e5f60.webp',
      'https://example.com/media/posters/campaigns/christmas-in-london-614a30287eb2.webp?w=480',
      'https://example.com/media/img/places/wd_Q12345678-7dafffc78d.jpg?w=320', // not a phone number
    ])
      expect(src(kept)).toBe(kept)
    expect(src('https://example.com/u/550e8400-e29b-41d4-a716-446655440000.jpg')).toBe('https://example.com/u/:redacted')
    expect(src('https://example.com/u/Zx81kQhiddenv4lueSecretToken123456.png')).toBe('https://example.com/u/:redacted')
    expect(src('https://example.com/u/Zx81kQhiddenv4lueSecretToken12-deadbeef.png')).toBe('https://example.com/u/:redacted')
    expect(src('https://example.com/a/jane.doe@example.com.a9a981030fa052f3.png')).toBe('https://example.com/a/:redacted')
    expect(src('https://example.com/reset/a9a981030fa052f3d366b65f41052068')).toBe('https://example.com/reset/:redacted')
  })

  test("a huge inlined stylesheet (a browser extension's) drops its big data: URIs; normal styles keep theirs", () => {
    const font = 'url(data:font/ttf;base64,' + 'A'.repeat(40000) + ')'
    const icon = 'url("data:image/png;base64,' + 'B'.repeat(1000) + '")'
    const rules = '.r{color:red}'.repeat(80000) // ~1 MB of CSS
    const css = (v: string) => {
      const a: Record<string, unknown> = { _cssText: v }
      maskAttrsFn('controls', '')(a, null, false)
      return a._cssText as string
    }
    const big = css(`@font-face{font-family:x;src:${font}}.i{background:${icon}}${rules}`)
    expect(big).toContain('src:url(data:,)}')
    expect(big).toContain(icon)
    expect(big).not.toContain('AAAA')
    const small = `@font-face{font-family:x;src:${font}}`
    expect(css(small)).toBe(small)
  })

  test("browser extensions' UI is blocked; a site's own web components are not", () => {
    /** A shadow host with `css` as its root's <style> (or as an adopted sheet), in the page. */
    const host = (tag: string, css: string, adopted = false): Element => {
      const h = document.createElement(tag)
      document.body.appendChild(h)
      const r = h.attachShadow({ mode: 'open' })
      if (adopted) {
        const s = new CSSStyleSheet()
        s.replaceSync(css)
        r.adoptedStyleSheets = [s]
      } else r.innerHTML = `<style>${css}</style>`
      r.innerHTML += '<div class="ui">UI</div>'
      return h
    }
    // Readwise's highlighter, by name: rrweb blocks it before it reads its 315 KB of CSS
    expect(host('readwise-tooltip-container', '.r{}').matches(BLOCKED)).toBe(true)
    expect(document.createElement('grammarly-desktop-integration').matches(BLOCKED)).toBe(true)
    // others: the reset that shuts the page's CSS out, first; or a file of the extension's own
    expect(extensionUi(host('x-highlighter', ':host > * { all: initial } :host > style { display: none } .tip { color: red }'))).toBe(true)
    expect(extensionUi(host('div', '.tip { background: url(chrome-extension://abcdef/i.png) }'))).toBe(true)
    expect(extensionUi(host('x-coupons', '@font-face { font-family: x; src: url(chrome-extension://abcdef/f.woff2) } .a { color: red }'))).toBe(true)
    expect(extensionUi(host('x-notes', ':host > * { all: initial }', true))).toBe(true)
    // a <link> to its own file, before it has loaded
    const ln = document.createElement('x-reader')
    document.body.appendChild(ln)
    ln.attachShadow({ mode: 'open' }).innerHTML = '<link rel="preload" as="style" href="moz-extension://abc/ui.css"><div>UI</div>'
    expect(extensionUi(ln)).toBe(true)
    // a site's own components: their styles, nothing of an extension's
    const site = [
      host('my-widget', ':host { display: block } .title { font-weight: 600 }'),
      host('stories-dot', ':host { display: inline-block; position: relative; width: var(--size, 48px) }'),
      host('my-card', ':host { display: block }', true),
      host('my-embed', ':host { all: initial; display: block }'), // a widget resetting only its host
      host('my-list', '.row { color: red } :host > * { all: initial }'), // the reset, but not first
      host('my-empty', ''),
      host('div', ':host>*{all:initial}.tip{color:red}'), // a site's embed on a <div>: the reset alone isn't enough
      host('my-media', '@media (min-width: 1px) { :host > * { all: initial } }'), // a grouping rule's body isn't read
    ]
    // a component the page defined that shuts the page's CSS out the same way (an embedded widget): still the site's
    customElements.define('site-chat', class extends HTMLElement {})
    site.push(host('site-chat', ':host > * { all: initial } .msg { color: red }'))
    for (const el of site) expect([el.tagName, extensionUi(el)]).toEqual([el.tagName, false])
    for (const el of site) expect(el.matches(BLOCKED)).toBe(false)
    expect(extensionUi(document.createElement('my-plain'))).toBe(false) // no shadow root
    expect(extensionUi(null)).toBe(false)
  })

  test('autocapture labels follow the level: hidden off controls at controls', () => {
    document.body.innerHTML = '<div id="d" title="Jane Doe"></div><button id="b" aria-label="Close"></button>'
    expect(labelFor(document.getElementById('d')!, 'controls')).toBeUndefined()
    expect(labelFor(document.getElementById('d')!, 'inputs')).toBe('Jane Doe')
    expect(labelFor(document.getElementById('b')!, 'controls')).toBe('Close')
  })

  test('replay options ignore sensitive fields and block uploads', () => {
    const o = replayOptions('inputs', ',.extra-mask', ',.extra-block')
    expect(o.ignoreSelector).toBe(SENSITIVE.replace(/ i\]/g, ']')) // happy-dom has no selector `i` flag; Chrome gets SENSITIVE
    expect(o.maskAllInputs).toBe(true)
    expect(o.blockSelector).toContain('img[src^="blob:"]')
    expect(o.blockSelector).toContain('input[type=file]')
    expect(o.blockSelector.endsWith(',.extra-block')).toBe(true)
    expect(replayOptions('text').blockSelector).toContain(',img,picture,video,image')
    expect(replayOptions('off').ignoreSelector).toBe(SECRET.replace(/ i\]/g, ']')) // at off only secrets are ignored
  })
})

describe('autocapture never sends values', () => {
  test('clicks, fields and submits carry no secret, no value, no length', () => {
    const f = form()
    const out: { e: string; p: unknown }[] = []
    const auto = createAuto({ level: () => 'inputs', capture: (e, p) => out.push({ e, p }), on: () => true, lastNav: () => 0 })
    for (const el of Array.from(f.querySelectorAll('input,textarea'))) {
      auto.field(el, 'focus', 1)
      auto.click({ target: el, clientX: 1, clientY: 1 } as unknown as MouseEvent, 2)
      auto.input({ target: el } as unknown as Event, 3)
    }
    auto.click({ target: document.querySelector('#who'), clientX: 5, clientY: 5 } as unknown as MouseEvent, 4)
    auto.click({ target: document.querySelector('.bio'), clientX: 5, clientY: 5 } as unknown as MouseEvent, 5)
    auto.submit({ target: f } as unknown as Event, 6)
    const json = JSON.stringify(out)
    for (const s of SECRETS) expect(json).not.toContain(s)
    expect(json).not.toContain('Jane') // a plain text field's value isn't sent either
    expect(json).not.toContain('1 Main St')
    expect(out.find((x) => x.e === '$form_submit')!.p).toEqual({
      fields: 9, types: ['email', 'password', 'text', 'tel', 'textarea'], form: 'checkout', action: '/pay',
    })
    const pwField = out.find((x) => x.e === '$field' && (x.p as { field: { type: string } }).field.type === 'password')!
    expect(pwField.p).toEqual({ action: 'focus', field: { type: 'password', name: 'password', sensitive: true } })
  })

  test('click text: kept for controls, scrubbed of PII, hidden at level text', () => {
    form()
    const btn = document.querySelector('button[type=submit]')!
    expect(textFor(btn, 'inputs')).toBe('Pay now')
    expect(textFor(btn, 'text')).toBeUndefined()
    expect(textFor(document.querySelector('#who')!, 'inputs')).toBe('********************')
    expect(textFor(document.querySelector('[name=password]')!, 'inputs')).toBeUndefined()
  })

  test("click text leaves out a masked or blocked child's words", () => {
    document.body.innerHTML =
      '<div id="row" role="button"><b>Jane Doe</b> <span data-ib-block><i>Thanks, our budget is 40k</i></span>' +
      ' <span class="ph-mask">Code 4821</span> <span class="ph-no-capture">hidden</span> <span>2h</span></div>'
    const row = document.getElementById('row')!
    expect(textFor(row, 'off')).toBe('Jane Doe 2h')
    expect(textFor(row, 'inputs')).toBe('Jane Doe 2h')
  })

  test('three quick clicks on one spot are a rage click', () => {
    form()
    const out: string[] = []
    const auto = createAuto({ level: () => 'inputs', capture: (e) => out.push(e), on: () => true, lastNav: () => 0 })
    const btn = document.querySelector('#who')
    for (const t of [1000, 1200, 1400]) auto.click({ target: btn, clientX: 50, clientY: 20 } as unknown as MouseEvent, t)
    expect(out.filter((e) => e === '$rage_click').length).toBe(1)
  })

  test('a tap on a label-wrapped radio is one click: two taps are no rage click', () => {
    document.body.innerHTML = `<label id="food"><input type="radio" name="topic" value="food"> Food</label>`
    const out: string[] = []
    const auto = createAuto({ level: () => 'inputs', capture: (e) => out.push(e), on: () => true, lastNav: () => 0 })
    const label = document.querySelector('#food')
    const radio = document.querySelector('#food input')
    const tap = (t: number) => {
      auto.click({ target: label, clientX: 50, clientY: 20 } as unknown as MouseEvent, t)
      // the browser then clicks the label's control, at the same spot
      auto.click({ target: radio, clientX: 50, clientY: 20 } as unknown as MouseEvent, t + 1)
    }
    tap(1000)
    tap(1400)
    expect(out.filter((e) => e === '$rage_click').length).toBe(0)
    expect(out.filter((e) => e === '$click').length).toBe(2)
    // a third tap within the second is a rage click, as on any control
    tap(1800)
    expect(out.filter((e) => e === '$rage_click').length).toBe(1)
    // a click right on the radio (no label in between) counts as itself
    auto.click({ target: radio, clientX: 50, clientY: 20 } as unknown as MouseEvent, 5000)
    expect(out.filter((e) => e === '$click').length).toBe(4)
  })

  test('a dead-click check pending when the page hides or leaves is dropped (Back restores it later)', () => {
    document.body.innerHTML = `<a id="go" href="/next">Next</a>`
    const timers: (() => void)[] = []
    const orig = globalThis.setTimeout
    globalThis.setTimeout = ((f: () => void) => (timers.push(f), 0)) as unknown as typeof setTimeout
    try {
      const out: string[] = []
      const auto = createAuto({ level: () => 'inputs', capture: (e) => out.push(e), on: () => true, lastNav: () => 0 })
      const a = document.querySelector('#go')
      auto.click({ target: a, clientX: 5, clientY: 5 } as unknown as MouseEvent, 1000)
      auto.hide(1200) // the link opened the next page; Back brings this one back from the cache
      auto.click({ target: a, clientX: 5, clientY: 5 } as unknown as MouseEvent, 2000)
      for (const f of timers) f()
      expect(timers.length).toBe(2)
      expect(out.filter((e) => e === '$dead_click').length).toBe(1)
    } finally {
      globalThis.setTimeout = orig
    }
  })
})

describe('replay records no secret', () => {
  const recordWith = (level: MaskLevel) => {
    const events: RrwebEvent[] = []
    const h = startReplay({
      level,
      mask: [],
      block: [],
      send: (b) => events.push(...b),
      every: () => 10,
      stop: () => {},
      report: (w, e) => {
        throw new Error(w + ': ' + String(e))
      },
      cfg: () => undefined,
      opts: {},
      fresh: true,
    })
    if (typeof h === 'string') throw new Error('replay declined: ' + h)
    return { events, h }
  }

  test('snapshot, typed input and attributes stay masked', async () => {
    form()
    document.body.insertAdjacentHTML(
      'beforeend',
      `<a id="mail" href="mailto:jane.doe@example.com">Mail us</a>
       <a id="reset" href="/reset?token=abc123secretvalue&utm_source=news">Reset</a>
       <img id="avatar" alt="Photo of jane.doe@example.com" src="/a.png?u=jane.doe@example.com">
       <button id="track" onclick="track('jane.doe@example.com')" title="Signed in as jane.doe@example.com">Me</button>
       <div id="card" data-user="jane.doe@example.com" title="4242 4242 4242 4242" class="profile">Profile</div>`,
    )
    const { events, h } = recordWith('inputs')
    // typing into the fields after the snapshot
    const typeInto = (sel: string, v: string) => {
      const el = document.querySelector(sel) as HTMLInputElement
      el.value = v
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    typeInto('[name=password]', 'hunter2-Secret!-more')
    typeInto('[name=email]', 'jane.doe@example.com.au')
    typeInto('[name=cardNumber]', '4242 4242 4242 4242 99')
    typeInto('[name=first_name]', 'Janet')
    // attribute mutations and added nodes after the snapshot
    document.getElementById('card')!.setAttribute('title', 'Owner: jane.doe@example.com')
    document.getElementById('card')!.setAttribute('onmouseover', 'steal()')
    document.body.insertAdjacentHTML('beforeend', '<a href="https://shop.example.com/invite?code=SECRETINVITE">Invite</a>')
    await new Promise((r) => setTimeout(r, 50))
    h.stop()
    expect(events.length).toBeGreaterThan(1)
    expect(events.some((e) => e.type === 2)).toBe(true)
    const json = JSON.stringify(events)
    for (const s of SECRETS) expect(json).not.toContain(s)
    for (const s of ['Janet', 'hunter2', 'abc123secretvalue', 'SECRETINVITE', 'steal()', 'track(']) expect(json).not.toContain(s)
    expect(json).toContain('mailto:*')
    expect(json).toContain('/reset?token=*&utm_source=news')
    expect(json).toContain('https://shop.example.com/a.png?u=********************') // the image still loads
    expect(json).toContain('"alt":"Photo of ********************"')
    expect(json).toContain('profile') // class names are kept (styles)
    // happy-dom gives rrweb empty text nodes and no mutation records: text masking and attribute mutations are
    // checked in real Chrome by demo/verify.ts
  })

  test('at off, typed values are recorded; secrets and marked or blocked fields are not', async () => {
    form()
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div data-ib-mask><input id="m" value="Mm1maskedv"></div><div class="ph-no-capture"><input id="b" value="Bb1blockedv"></div>' +
        '<form><input type="hidden" name="authenticity_token" value="Zx81kQhiddenv4lue"></form>' +
        '<input type="tel" id="cvc" placeholder="CVC"><input id="note" name="note">',
    )
    const { events, h } = recordWith('off')
    const typeInto = (sel: string, v: string) => {
      const el = document.querySelector(sel) as HTMLInputElement
      el.value = v
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    typeInto('[name=password]', 'hunter2-Secret!-more')
    typeInto('[name=cardNumber]', '4242 4242 4242 4242 99')
    typeInto('[name=first_name]', 'Janet')
    typeInto('[name=email]', 'janet.roe@example.org')
    typeInto('#m', 'Mm2maskedtyped')
    typeInto('#b', 'Bb2blockedtyped')
    // a number-pad code box and a card typed into a plain field, half done
    typeInto('#cvc', '7391')
    typeInto('#note', '5555 5555 5555 444')
    await new Promise((r) => setTimeout(r, 50))
    h.stop()
    const json = JSON.stringify(events)
    expect(json).not.toContain('"7391"')
    expect(json).not.toContain('5555 5555')
    expect(json).toContain('Janet')
    expect(json).toContain('1 Main St')
    // email and phone fields are recorded as typed at off, like any other field
    for (const s of ['jane.doe@example.com', 'janet.roe@example.org', '+1 415 555 0134']) expect(json).toContain(s)
    for (const s of OFF_SECRETS) expect(json).not.toContain(s)
    for (const s of ['hunter2', 'Mm1maskedv', 'Mm2maskedtyped', 'Bb1blockedv', 'Bb2blockedtyped', 'Zx81kQhiddenv4lue']) expect(json).not.toContain(s)
  })

  test('a password field a "show password" toggle turned into text stays sensitive at every level', () => {
    document.body.innerHTML = '<input id="pw" type="text" data-rr-is-password="true">'
    const pw = document.getElementById('pw') as HTMLElement
    expect(isSensitive(pw)).toBe(true)
    for (const level of ['off', 'inputs'] as MaskLevel[]) expect(inputFn(level, '')('mySecretPw', pw)).toBe('********')
  })

  test('a hidden field, a CSRF meta tag and data-* inside a mask never reach the replay lane', async () => {
    document.head.insertAdjacentHTML('beforeend', '<meta name="_csrf" content="Bb22springCSRF"><meta name="api-key" content="Cc33apiKEY">')
    document.body.innerHTML = `
      <form><input type="hidden" name="authenticity_token" value="Zx81kQhiddenv4lue"><input name="q" value="Janet"></form>
      <div data-ib-mask data-name="Jane Doe" data-uid="u-829104">x</div>`
    const { events, h } = recordWith('inputs')
    await new Promise((r) => setTimeout(r, 20))
    h.stop()
    document.head.querySelectorAll('meta[content]').forEach((m) => m.remove())
    const json = JSON.stringify(events)
    expect(json).toContain('authenticity_token')
    for (const s of ['Zx81kQhiddenv4lue', 'Bb22springCSRF', 'Cc33apiKEY', 'Jane Doe', 'u-829104', 'Janet']) expect(json).not.toContain(s)
  })

  test('level controls masks the attributes of non-controls, keeps control labels', async () => {
    document.body.innerHTML = '<p title="Shipping to Jane">Jane Doe</p><button title="Save changes">Save</button>'
    const { events, h } = recordWith('controls')
    await new Promise((r) => setTimeout(r, 20))
    h.stop()
    const json = JSON.stringify(events)
    expect(json).not.toContain('Jane')
    expect(json).toContain('"title":"******** ** ****"')
    expect(json).toContain('"title":"Save changes"')
  })
})

describe('replay.inlineImages', () => {
  // production 2026-12-02: a web app's icons behind its API's auth (Burst's /api/icon/*, IonCipher's repo icons) were
  // broken in every replay: the player loads images from another origin, without the visitor's cookies
  const PX = 'data:image/webp;base64,' + 'U'.repeat(3000)
  const proto = HTMLCanvasElement.prototype as unknown as Record<string, unknown>
  const saved = { getContext: proto.getContext, toDataURL: proto.toDataURL }
  let drawn: number[][] = []
  let out = PX
  afterEach(() => {
    Object.assign(proto, saved)
    INLINE.used = 0
    INLINE.seen.clear()
    out = PX
  })
  const O = 'https://shop.example.com'
  /** A loaded image (happy-dom loads none) of natural w×h, rendered at rw×rh, showing `cur` (its src by default). */
  function loaded(img: Element, w = 180, h = 180, rw = 24, rh = 24, cur?: string): HTMLImageElement {
    const v = { complete: true, naturalWidth: w, naturalHeight: h, width: rw, height: rh, currentSrc: cur || new URL(img.getAttribute('src')!, O).href }
    for (const [k, x] of Object.entries(v)) Object.defineProperty(img, k, { value: x, configurable: true })
    return img as HTMLImageElement
  }
  function canvas(): void {
    drawn = []
    proto.getContext = function (this: HTMLCanvasElement) {
      return { drawImage: (_i: unknown, _x: number, _y: number, w: number, h: number) => drawn.push([this.width, this.height, w, h]) }
    }
    proto.toDataURL = () => out
  }
  const ICON = O + '/api/icon/acme.example?v=Zx81kQhiddenv4lueSecretToken123456'
  const page = (inner: string) => {
    document.body.innerHTML = inner
    return (id: string) => document.getElementById(id)!
  }
  type O = { level?: MaskLevel; mask?: string; block?: string; list?: unknown; late?: (i: HTMLImageElement, d: string) => void; live?: () => boolean }
  const make = (o: O = {}) => inliner('list' in o ? o.list : ['/api/icon/*'], o.level || 'inputs', o.mask || '', o.block || '', o.late || (() => {}), o.live || (() => true))
  const rec = (el: Element, o: O = {}, inl = make(o)) => {
    const a: Record<string, unknown> = { src: el.getAttribute('src'), srcset: el.getAttribute('srcset') || undefined }
    if (!a.srcset) delete a.srcset
    maskAttrsFn(o.level || 'inputs', o.mask || '', undefined, inl)(a, el, false)
    return a
  }

  test('a small same-origin image on a listed path goes as its pixels, downscaled; its srcset is dropped', () => {
    canvas()
    const $ = page(`<img id="i" src="${ICON}" srcset="${ICON} 2x"><img id="j" src="${O}/api/icon/big">`)
    expect(rec(loaded($('i')))).toEqual({ src: PX })
    expect(drawn).toEqual([[48, 48, 48, 48]]) // twice its rendered 24 px, not its natural 180
    expect(INLINE.used).toBe(PX.length)
    rec(loaded($('j'), 400, 200, 600, 300))
    expect(drawn[1]).toEqual([128, 64, 128, 64]) // at most 128 px on the long side
  })

  test('off by default; never off the list, off the origin, masked, blocked, typed, at `text`, in a <picture>, a frame or with crossorigin', () => {
    canvas()
    const other = ICON.replace('shop.example.com', 'evil.example')
    const $ = page(
      `<img id="i" src="${ICON}"><img id="o" src="${other}"><img id="n" src="${O}/api/me/photo.png">` +
        `<div data-ib-mask><img id="m" src="${ICON}"></div><div class="ph-mask"><img id="pm" src="${ICON}"></div>` +
        `<div class="secret"><img id="x" src="${ICON}"></div><div class="no"><img id="b" src="${ICON}"></div>` +
        `<div contenteditable><img id="t" src="${ICON}"></div><picture><img id="p" src="${ICON}"></picture>` +
        `<img id="c" src="${ICON}" crossorigin="anonymous">`,
    )
    // an image in a same-origin frame's document (its host may be masked: deep() doesn't climb out of a frame)
    const fd = document.implementation.createHTMLDocument('')
    fd.body.innerHTML = `<img id="f" src="${ICON}">`
    const f = fd.getElementById('f')!
    for (const id of ['i', 'o', 'n', 'm', 'pm', 'x', 'b', 't', 'p', 'c']) loaded($(id))
    loaded(f)
    const url = (s: unknown) => typeof s == 'string' && s.indexOf('https://') === 0
    expect(make({ list: undefined })).toBeUndefined()
    expect(make({ list: [] })).toBeUndefined()
    expect(make({ level: 'text' })).toBeUndefined()
    expect(url(rec($('i'), { list: undefined }).src)).toBe(true)
    expect(url(rec($('i'), { level: 'text' }).src)).toBe(true)
    for (const id of ['o', 'n', 'm', 'pm', 't', 'p', 'c']) expect([id, url(rec($(id)).src)]).toEqual([id, true])
    expect(url(rec($('x'), { mask: ',.secret' }).src)).toBe(true)
    expect(url(rec($('b'), { block: ',.no' }).src)).toBe(true)
    expect(url(rec(f).src)).toBe(true)
    expect(drawn).toEqual([])
    expect(rec($('i')).src).toBe(PX) // the control
  })

  test("a page's own data: or blob: image (an upload preview) never goes, whatever the list says", () => {
    canvas()
    const $ = page('<img id="d" src="data:image/png;base64,AAAA"><img id="u" src="blob:https://shop.example.com/1f0e">')
    for (const id of ['d', 'u']) {
      loaded($(id))
      expect(rec($(id), { list: ['/**'] }).src).toBe('')
    }
    expect(drawn).toEqual([])
  })

  test('one URL is drawn once a page load: copies reuse it, a failure is remembered, the budget is charged once', () => {
    canvas()
    const $ = page([1, 2, 3, 4, 5].map((i) => `<img id="i${i}" src="${ICON}">`).join('') + `<img id="t" src="${O}/api/icon/t">`)
    for (let i = 1; i <= 5; i++) expect(rec(loaded($('i' + i))).src).toBe(PX)
    expect(drawn.length).toBe(1)
    expect(INLINE.used).toBe(PX.length)
    // a tainted canvas (a redirect to another origin): the URL stays, and it isn't drawn again
    proto.toDataURL = () => {
      throw new Error('SecurityError')
    }
    loaded($('t'))
    expect(rec($('t')).src).not.toMatch(/^data:/)
    expect(rec($('t')).src).not.toMatch(/^data:/)
    expect(drawn.length).toBe(2)
  })

  test('the caps: 16 KB an image, 512 KB a page load (then nothing is drawn), 256 KB an event, no huge image decoded', () => {
    canvas()
    const n = 200
    const $ = page(Array.from({ length: n }, (_, i) => `<img id="i${i}" src="${O}/api/icon/${i}">`).join('') + `<img id="h" src="${O}/api/icon/huge">`)
    for (let i = 0; i < n; i++) loaded($('i' + i))
    out = 'data:image/webp;base64,' + 'U'.repeat(INLINE.one)
    expect(rec($('i0')).src).not.toMatch(/^data:/) // over 16 KB
    out = PX
    // 4000×3000 natural: never drawn
    expect(rec(loaded($('h'), 4000, 3000)).src).not.toMatch(/^data:/)
    expect(drawn.length).toBe(1)
    // one event (each rec here is one): at most 256 KB of inlined images, repeats counted
    const inl = make()
    let got = 0
    for (let i = 1; i < n; i++) if (rec($('i' + i), {}, inl).src === PX) got++
    expect(got).toBe(Math.floor(INLINE.event / PX.length))
    expect(inl!.n).toBeLessThanOrEqual(INLINE.event)
    // across events: at most 512 KB a page load, then nothing more is drawn
    let total = 0
    for (let i = 1; i < n; i++) if (rec($('i' + i)).src === PX) total++
    expect(INLINE.used).toBeLessThanOrEqual(INLINE.max)
    expect(total).toBe(Math.floor(INLINE.max / PX.length))
    const before = drawn.length
    for (let i = 1; i < n; i++) rec($('i' + i))
    expect(drawn.length).toBe(before)
  })

  test('an image still loading goes once it has loaded, checked again then; a src swapped to a listed path is seen', () => {
    canvas()
    const $ = page(`<img id="i" src="${ICON}"><div id="w"><img id="j" src="${ICON}"></div><img id="s" src="${O}/api/icon/new">`)
    const got: [string, string][] = []
    const late = (img: HTMLImageElement, d: string) => got.push([img.id, d])
    expect(rec($('i'), { late }).src).toMatch(/^https:/)
    expect(rec($('j'), { late }).src).toMatch(/^https:/)
    // a placeholder swapped to a listed icon: in the mutation, currentSrc is still the old URL and it isn't complete
    for (const [k, x] of Object.entries({ complete: false, currentSrc: O + '/static/placeholder.svg' })) Object.defineProperty($('s'), k, { value: x, configurable: true })
    expect(rec($('s'), { late }).src).toMatch(/^https:/)
    loaded($('i'))
    loaded($('j'))
    loaded($('s'))
    $('w').setAttribute('data-ib-mask', '') // masked while it loaded
    for (const id of ['i', 'j', 's']) $(id).dispatchEvent(new Event('load'))
    expect(got.map((g) => g[0])).toEqual(['i', 's'])
    expect(got[0]![1]).toBe(PX)
  })

  test("a stopped recorder's late load draws nothing", () => {
    canvas()
    const $ = page(`<img id="i" src="${ICON}">`)
    const got: string[] = []
    let live = true
    rec($('i'), { late: (img) => got.push(img.id), live: () => live })
    live = false
    loaded($('i')).dispatchEvent(new Event('load'))
    expect(got).toEqual([])
    expect(drawn).toEqual([])
    expect(INLINE.used).toBe(0)
  })
})
