import { describe, expect, test } from 'bun:test'
import { createLimit, start as startReplay } from '../src/replay'
import { LIMITS, type RrwebEvent } from '../src/protocol'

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
