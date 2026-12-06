import { describe, expect, setSystemTime, test } from 'bun:test'
import { createCheckout, createCut, createLimit, start as startReplay, type Change, type SNode } from '../src/replay'
import { LIMITS, type RrwebEvent } from '../src/protocol'
import { BLOCKED } from '../src/mask'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Starts the recorder with the replay lane's interval at `every`, clicks once, and counts chunks 2.3 s later. */
async function clickThenCount(every: number): Promise<{ chunks: RrwebEvent[][]; after: number }> {
  document.body.innerHTML = '<button id="go">Go</button>'
  const chunks: RrwebEvent[][] = []
  const h = startReplay({
    level: 'inputs',
    mask: [],
    block: [],
    send: (b) => void chunks.push(b),
    every: () => every,
    stop: () => {},
    report: (w, e) => {
      throw new Error(w + ': ' + String(e))
    },
    cfg: () => undefined,
    opts: {},
    fresh: true,
  })
  if (typeof h === 'string') throw new Error('replay declined: ' + h)
  try {
    expect(chunks.length).toBe(1) // meta + full snapshot, at once
    document.getElementById('go')!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 5, clientY: 5 }))
    await wait(2300)
    return { chunks, after: chunks.length }
  } finally {
    h.stop()
  }
}

describe('replay chunks', () => {
  test('a chunk with a click goes within 2 s, not at the lane interval', async () => {
    const { chunks, after } = await clickThenCount(LIMITS.replayFlushMs)
    expect(after).toBe(2)
    expect(chunks[1]!.some((e) => e.type === 3 && (e.data as { source?: number }).source === 2)).toBe(true)
  }, 10000)

  test('when ingest asked for fewer sends (flush_s raised the interval), a click waits for it', async () => {
    const { after } = await clickThenCount(60000)
    expect(after).toBe(1)
  }, 10000)
})

describe('replay budget', () => {
  // a JS animation rewriting one element's style every frame (React Native Web) used the 20 MB page budget in minutes
  test('one element animating: 100 changes, then the rest merged, and the last state still goes out', async () => {
    const released: { id: number; attributes: Record<string, unknown> }[][] = []
    const limit = createLimit((a) => void released.push(a))
    const t0 = Date.now()
    let kept = 0
    // 60 frames a second for 10 s on element 7; element 8 changes once a second
    for (let i = 1; i <= 600; i++) {
      const ev = { type: 3, timestamp: t0 + (i * 1000) / 60, data: { source: 0, adds: [], removes: [], texts: [], attributes: [{ id: 7, attributes: { style: { opacity: String(i / 600) } } }, ...(i % 60 ? [] : [{ id: 8, attributes: { class: 'n' + i } }])] } } as unknown as RrwebEvent
      if (limit.pass(ev)) kept += (ev.data as { attributes: { id: number }[] }).attributes.filter((a) => a.id === 7).length
    }
    // 600 without the limit: 100 at once plus the tokens back by then (10 a second), and the rest waits
    expect(kept).toBeGreaterThan(100)
    expect(kept).toBeLessThan(130)
    await wait(1100)
    expect(released.length).toBe(1)
    expect(released[0]).toEqual([{ id: 7, attributes: { style: { opacity: '1' } } }]) // the last state; element 8 never waited
    // adds, removes and text are never thinned
    const add = { type: 3, timestamp: t0 + 10_001, data: { source: 0, adds: [{ parentId: 1, nextId: null, node: { type: 2, id: 9 } }], removes: [], texts: [], attributes: [{ id: 7, attributes: { style: { opacity: '0' } } }] } } as unknown as RrwebEvent
    expect(limit.pass(add)).toBe(true)
    expect((add.data as { attributes: unknown[] }).attributes.length).toBe(1)
  })

  const attrs = (id: number, attributes: Record<string, unknown>, t: number, adds: unknown[] = []) => ({ type: 3, timestamp: t, data: { source: 0, adds, removes: [], texts: [], attributes: [{ id, attributes }] } }) as unknown as RrwebEvent
  const out = (released: { attributes: Record<string, unknown> }[][], kept: RrwebEvent[]) => [...kept.flatMap((e) => (e.data as { attributes: { attributes: Record<string, unknown> }[] }).attributes), ...released.flat()].map((a) => a.attributes)

  test('a change after held ones never goes before them: the last state wins', () => {
    const released: { id: number; attributes: Record<string, unknown> }[][] = []
    const kept: RrwebEvent[] = []
    const limit = createLimit((a) => void released.push(a))
    for (let i = 1; i <= 101; i++) {
      const ev = attrs(3, { class: 'open' + i }, 1000)
      if (limit.pass(ev)) kept.push(ev)
    }
    // 150 ms later a token is back, but the element has a change held: this one waits with it
    const late = attrs(3, { class: 'closed' }, 1150)
    expect(limit.pass(late)).toBe(false)
    limit.drain()
    expect(out(released, kept).at(-1)).toEqual({ class: 'closed' })
    // a change with adds passes whole, and what was held for its element goes out first
    for (let i = 1; i <= 101; i++) limit.pass(attrs(4, { class: 'a' + i }, 5000))
    const n = released.length
    const add = attrs(4, { class: 'b' }, 5100, [{ parentId: 1, nextId: null, node: { type: 2, id: 9 } }])
    expect(limit.pass(add)).toBe(true)
    expect(released.length).toBe(n + 1)
    expect(released.at(-1)![0]!.attributes).toEqual({ class: 'a101' })
  })

  test("one(id) sends what's held for an element now (an inlined image's late src then can't be overwritten)", () => {
    const released: { id: number; attributes: Record<string, unknown> }[][] = []
    const limit = createLimit((a) => void released.push(a))
    for (let i = 1; i <= 101; i++) limit.pass(attrs(6, { src: 'https://shop.example.com/api/icon/' + i }, 1000))
    limit.pass(attrs(7, { class: 'x' }, 1000))
    expect(released.length).toBe(0)
    limit.one(6)
    expect(released).toEqual([[{ id: 6, attributes: { src: 'https://shop.example.com/api/icon/101' } }]])
    limit.drain() // the held src never comes again, after the image
    expect(released.flat().filter((a) => a.id === 6).length).toBe(1)
  })

  test('a whole style string, then a diff: the string goes out before the diff is held', () => {
    const released: { id: number; attributes: Record<string, unknown> }[][] = []
    const limit = createLimit((a) => void released.push(a))
    for (let i = 1; i <= 100; i++) limit.pass(attrs(5, { style: { width: i + 'px' } }, 1000))
    limit.pass(attrs(5, { style: 'color: red; width: 10px;' }, 1000))
    limit.pass(attrs(5, { style: { width: '20px' } }, 1000))
    limit.drain()
    expect(released.map((r) => r[0]!.attributes.style)).toEqual(['color: red; width: 10px;', { width: '20px' }])
  })
})

/** The recorder with its chunks collected. */
function rec(chunks: RrwebEvent[][]) {
  const h = startReplay({
    level: 'inputs',
    mask: [],
    block: [],
    send: (b) => void chunks.push(b),
    every: () => LIMITS.replayFlushMs,
    stop: () => {},
    report: (w, e) => {
      throw new Error(w + ': ' + String(e))
    },
    cfg: () => undefined,
    opts: {},
    fresh: true,
  })
  if (typeof h === 'string') throw new Error('replay declined: ' + h)
  return h
}
const setHidden = (h: boolean) => {
  if (h) Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
  else delete (document as unknown as { visibilityState?: string }).visibilityState
  document.dispatchEvent(new Event('visibilitychange'))
}
const tags = (chunks: RrwebEvent[][]) => chunks.flat().filter((e) => e.type === 5).map((e) => (e.data as { tag: string }).tag)
const fulls = (chunks: RrwebEvent[][]) => chunks.flat().filter((e) => e.type === 2).length

describe('hidden and visible in the stream', () => {
  // Dozer 2026-12-03: 89 minutes with ~33 s visible played as one frozen frame for the rest
  test('the hide flush ends with $hidden; the return adds $visible; a recording that starts after a hidden stop says $visible', () => {
    document.body.innerHTML = '<p>hi</p>'
    const chunks: RrwebEvent[][] = []
    const h = rec(chunks)
    try {
      expect(tags(chunks)).toEqual([]) // visible from the start: no marker
      setHidden(true)
      h.flush() // what the core does on the hide, before it beacons the queue
      const last = chunks.at(-1)!.at(-1)!
      expect(last).toMatchObject({ type: 5, data: { tag: '$hidden', payload: {} } })
      expect(typeof last.timestamp).toBe('number')
      setHidden(false)
      h.flush()
      expect(tags(chunks)).toEqual(['$hidden', '$visible'])
      setHidden(true)
      h.flush()
    } finally {
      h.stop() // replay pauses 60 s into a hide
    }
    // restarted while still hidden (a masking change, another person signing in, from a background tab): says so
    const bg: RrwebEvent[][] = []
    const h1 = rec(bg)
    try {
      h1.flush()
      expect(bg.flat().map((e) => e.type)).toEqual([4, 2, 5])
      expect(tags(bg)).toEqual(['$hidden'])
    } finally {
      h1.stop()
    }
    delete (document as unknown as { visibilityState?: string }).visibilityState
    const next: RrwebEvent[][] = []
    const h2 = rec(next) // back: a new recording
    try {
      h2.flush()
      expect(next.flat().map((e) => e.type)).toEqual([4, 2, 5])
      expect(tags(next)).toEqual(['$visible'])
    } finally {
      h2.stop()
    }
  })
})

describe('extra full snapshots', () => {
  // IonRift 2026-12-03: the first snapshot was the app's 32-node shell, the chunk with React's first render never
  // arrived, and 165 s played blank
  test('once, 1 s after the first burst that outgrows the first snapshot (an app shell, then its first render)', async () => {
    let took = 0
    const c = createCheckout(() => void took++, true)
    c.seen(4, 0)
    c.seen(2, 32) // the shell
    c.seen(3, 10) // a spinner
    await wait(1100)
    expect(took).toBe(0)
    c.seen(3, 400) // the first render
    expect(took).toBe(0) // not mid-burst
    await wait(1100)
    expect(took).toBe(1)
    c.seen(2, 442) // the snapshot it took
    c.seen(3, 5000) // a much bigger view later: the periodic snapshot covers it
    await wait(1100)
    expect(took).toBe(1)
  }, 10000)

  test('not in a later recording on the page (a restart), nor past 30 s into the first', async () => {
    let took = 0
    const later = createCheckout(() => void took++, false) // an SPA's restart: rotation, masking, sign-in
    later.seen(2, 32)
    later.seen(3, 400, 0)
    const first = createCheckout(() => void took++, true)
    first.seen(2, 32)
    setSystemTime(new Date(Date.now() + 31000))
    try {
      first.seen(3, 400, 0)
    } finally {
      setSystemTime()
    }
    await wait(1100)
    expect(took).toBe(0)
  }, 10000)

  test('the periodic one needs the visitor: a click, typing or a scroll, not a ticking clock or the mouse alone', () => {
    let took = 0
    const c = createCheckout(() => void took++, false)
    c.seen(2, 100)
    c.seen(3, 3, 0) // a clock or a carousel rewriting the DOM
    c.seen(3, 0, 1) // the mouse moving
    c.seen(3, 0, 6) // a touch moving
    c.tick()
    expect(took).toBe(0)
    for (const src of [2, 3, 5]) {
      c.seen(3, 0, src)
      c.tick()
      c.seen(2, 100) // the snapshot it took
    }
    expect(took).toBe(3)
    c.tick()
    expect(took).toBe(3)
  })

  test('every 5 minutes while visible, when something happened; the snapshot goes in a chunk of its own', () => {
    document.body.innerHTML = '<button id="go">Go</button>'
    const real = globalThis.setInterval
    let tick: (() => void) | null = null
    globalThis.setInterval = ((fn: () => void, ms: number) => {
      if (ms === 5 * 60 * 1000) tick = fn
      return real(() => {}, 1e9)
    }) as typeof setInterval
    const chunks: RrwebEvent[][] = []
    let h: ReturnType<typeof rec>
    try {
      h = rec(chunks)
    } finally {
      globalThis.setInterval = real
    }
    const go = () => document.getElementById('go')!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 5, clientY: 5 }))
    try {
      expect(tick).not.toBeNull()
      tick!()
      expect(fulls(chunks)).toBe(1) // nothing happened: no snapshot
      go()
      tick!()
      expect(fulls(chunks)).toBe(2)
      expect(chunks.at(-1)!.map((e) => e.type)).toEqual([4, 2]) // sent at once; the click went in the chunk before it
      expect(chunks.at(-2)!.some((e) => e.type === 3)).toBe(true)
      tick!()
      expect(fulls(chunks)).toBe(2) // nothing since
      go()
      setHidden(true)
      tick!()
      expect(fulls(chunks)).toBe(2) // hidden: none
      setHidden(false)
      tick!()
      expect(fulls(chunks)).toBe(3)
      // a snapshot counts at its real length, not 200 KB: a small page's periodic snapshots go on long past 50
      for (let i = 0; i < 60; i++) {
        go()
        tick!()
      }
      expect(fulls(chunks)).toBe(63)
    } finally {
      h!.stop()
    }
  })
})

describe("browser extensions' UI", () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgo' + 'A'.repeat(27000)
  /** A shadow host holding `css` in a <style> and `html`, appended to `parent`. */
  const host = (parent: Element, tag: string, css: string, html: string): Element => {
    const h = document.createElement(tag)
    parent.appendChild(h)
    h.attachShadow({ mode: 'open' }).innerHTML = `<style>${css}</style>${html}`
    return h
  }
  const nodes = (n: SNode, out: SNode[] = []): SNode[] => {
    out.push(n)
    for (const c of n.childNodes || []) nodes(c, out)
    return out
  }

  test("the snapshot keeps the site's components; an extension's shadow root is left out", () => {
    document.body.innerHTML = '<main id="app"><h1>Pricing</h1><button id="buy">Buy</button></main>'
    host(document.getElementById('app')!, 'my-widget', ':host { display: block } .title { font-weight: 600 }', '<p class="site-title">Plans</p><slot></slot>')
    host(document.body, 'readwise-tooltip-container', `:host>*{all:initial}.icon{background:url(${PNG})}`, '<div class="Toastify"></div>')
    const x = host(document.body, 'x-highlighter', `:host > * { all: initial } .logo { background: url(${PNG}) }`, '<div class="tip">Save</div>')
    x.innerHTML = '<span class="light-child"></span>' // its light DOM stays
    const sent: RrwebEvent[] = []
    const h = startReplay({ level: 'off', mask: [], block: [], send: (b) => void sent.push(...b), every: () => 10, stop: () => {}, report: (w, e) => {
      throw new Error(w + ': ' + String(e))
    }, cfg: () => undefined, opts: {}, fresh: true })
    if (typeof h === 'string') throw new Error('replay declined: ' + h)
    h.stop()
    const snap = sent.find((e) => e.type === 2)!
    const json = JSON.stringify(snap)
    expect(json).not.toContain('iVBORw0KGgo') // no extension's bytes
    expect(json).not.toContain('Toastify')
    expect(json).not.toContain('"class":"tip"')
    const all = nodes((snap.data as { node: SNode }).node)
    const tag = (t: string) => all.find((n) => (n as { tagName?: string }).tagName === t)!
    // Readwise by name: rrweb's empty box
    expect(tag('readwise-tooltip-container').attributes).toEqual({ rr_width: '0px', rr_height: '0px' })
    expect(tag('readwise-tooltip-container').childNodes).toEqual([])
    // an unnamed one: the element and its light DOM, no shadow root
    expect(tag('x-highlighter').childNodes!.map((n) => [n.isShadow, n.attributes && n.attributes.class])).toEqual([[undefined, 'light-child']])
    // the site's own component, shadow root and all
    const w = tag('my-widget')
    expect(w.isShadowHost).toBe(true)
    expect(nodes(w).some((n) => n.isShadow && n.attributes && n.attributes.class === 'site-title')).toBe(true)
    expect(nodes(w).some((n) => n.attributes && String(n.attributes._cssText).includes('font-weight'))).toBe(true)
    expect(all.some((n) => n.attributes && n.attributes.id === 'buy')).toBe(true)
  })

  test("nothing added later into a blocked or an extension's shadow root goes; the site's changes do", () => {
    document.body.innerHTML = ''
    const site = host(document.body, 'my-widget', ':host { display: block }', '<p>Plans</p>')
    const rw = document.createElement('readwise-tooltip-container')
    document.body.appendChild(rw)
    rw.attachShadow({ mode: 'open' })
    const late = document.createElement('x-notes')
    document.body.appendChild(late)
    const lateRoot = late.attachShadow({ mode: 'open' }) // empty when its host is recorded
    const chat = host(document.body, 'my-chat', ':host { display: block }', '')
    chat.setAttribute('data-ib-block', '') // the site blocks it
    const live: Record<number, Element> = { 1: document.body, 10: rw, 20: site, 30: late, 50: chat }
    const cut = createCut((id) => live[id] || null, BLOCKED)
    const el = (id: number, tagName: string, extra: Partial<SNode> = {}): SNode => ({ type: 2, id, tagName, attributes: {}, childNodes: [], ...extra }) as SNode
    const add = (parentId: number, node: SNode) => ({ parentId, node })
    // Readwise adds its style straight into its blocked host's shadow root (rrweb records that)
    expect(cut.under(add(10, el(11, 'style', { isShadow: true, childNodes: [{ type: 3, id: 12 } as SNode] })))).toBe(true)
    expect(cut.under(add(11, el(13, 'div')))).toBe(true) // and under what was left out
    // an unnamed one whose sheet comes after its host: kept until it is one, then left out
    expect(cut.under(add(30, el(31, 'div', { isShadow: true })))).toBe(false)
    lateRoot.innerHTML = '<style>:host > * { all: initial }</style><div></div>'
    expect(cut.under(add(30, el(32, 'style', { isShadow: true })))).toBe(true)
    // the site's own: into its component's shadow root, and the page
    expect(cut.under(add(20, el(21, 'p', { isShadow: true })))).toBe(false)
    expect(cut.under(add(1, el(2, 'section')))).toBe(false)
    // a site's node placed before one left out goes last: the player never got that one
    const before = { parentId: 20, nextId: 11, node: el(22, 'p', { isShadow: true }) }
    expect(cut.under(before)).toBe(false)
    expect(before.nextId).toBeNull()
    // a shadow host the site blocks: nothing goes into it while it is blocked (rrweb's leak); once it isn't, as before
    expect(cut.under(add(50, el(51, 'p', { isShadow: true })))).toBe(true)
    chat.removeAttribute('data-ib-block')
    expect(cut.under(add(50, el(52, 'p', { isShadow: true })))).toBe(false)
    const d: Change = {
      source: 0,
      adds: [],
      texts: [{ id: 12 }, { id: 21 }],
      attributes: [{ id: 10, attributes: { 'data-active': 'true' } }, { id: 13, attributes: { class: 'open' } }, { id: 2, attributes: { class: 'shown' } }],
      removes: [{ parentId: 11, id: 12 }, { parentId: 1, id: 10 }, { parentId: 50, id: 51 }],
    }
    expect(cut.keep(d)).toBe(true)
    expect(d.texts).toEqual([{ id: 21 }])
    expect(d.attributes).toEqual([{ id: 10, attributes: { 'data-active': 'true' } }, { id: 2, attributes: { class: 'shown' } }]) // a host's own
    expect(d.removes).toEqual([{ parentId: 1, id: 10 }]) // the host leaving the page still goes
    // a change all inside what was left out: dropped whole; so are a click and a scroll on its nodes
    expect(cut.keep({ source: 0, adds: [], texts: [{ id: 12 }], attributes: [], removes: [] })).toBe(false)
    expect(cut.keep({ source: 2, id: 13 })).toBe(false)
    expect(cut.keep({ source: 3, id: 32 })).toBe(false)
    expect(cut.keep({ source: 2, id: 21 })).toBe(true) // a click in the site's component
    expect(cut.keep({ source: 2, id: 50 })).toBe(true) // and on what the site blocked: rrweb decides, as before
    // a node recorded again outside (a new snapshot, a move) is the page's again
    cut.node(el(13, 'div'))
    expect(cut.keep({ source: 2, id: 13 })).toBe(true)
    // adopted sheets: an extension's are dropped with their later rule changes; the page's go; ids restart at a snapshot
    expect(cut.keep({ source: 15, id: 10, styles: [{ styleId: 1 }] })).toBe(false)
    expect(cut.keep({ source: 8, styleId: 1 })).toBe(false)
    expect(cut.keep({ source: 15, id: 20, styles: [{ styleId: 2 }] })).toBe(true)
    expect(cut.keep({ source: 15, id: 50, styles: [{ styleId: 3 }] })).toBe(true) // the site's blocked host: may share it
    expect(cut.keep({ source: 8, styleId: 2 })).toBe(true)
    cut.snap()
    expect(cut.keep({ source: 8, styleId: 1 })).toBe(true)
  })

  test("an element the site blocks for a while (a lazy image's data: placeholder) records as before once it isn't", () => {
    document.body.innerHTML = '<img id="lazy" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">'
    const img = document.getElementById('lazy')!
    const cut = createCut((id) => (id === 40 ? img : null), BLOCKED)
    const box = { type: 2, id: 40, tagName: 'img', attributes: { rr_width: '300px', rr_height: '200px' }, childNodes: [] } as unknown as SNode
    cut.node(box) // rrweb's box in the snapshot
    img.setAttribute('src', 'https://shop.example.com/photo.jpg')
    const d: Change = { source: 0, adds: [], texts: [], removes: [], attributes: [{ id: 40, attributes: { src: 'https://shop.example.com/photo.jpg' } }] }
    expect(cut.keep(d)).toBe(true)
    expect(d.attributes!.length).toBe(1)
    expect(cut.keep({ source: 2, id: 40 })).toBe(true)
    expect(cut.under({ parentId: 40, node: { type: 2, id: 41, tagName: 'span', attributes: {}, childNodes: [] } as unknown as SNode })).toBe(false)
  })
})
