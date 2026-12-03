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
  test('one element animating: 100 changes, then 10 a second, and the last state still goes out', async () => {
    const released: { id: number; attributes: Record<string, unknown> }[][] = []
    const limit = createLimit((a) => void released.push(a))
    const t0 = Date.now()
    let kept = 0
    // 60 frames a second for 10 s on element 7; element 8 changes once a second
    for (let i = 1; i <= 600; i++) {
      const ev = { type: 3, timestamp: t0 + (i * 1000) / 60, data: { source: 0, adds: [], removes: [], texts: [], attributes: [{ id: 7, attributes: { style: { opacity: String(i / 600) } } }, ...(i % 60 ? [] : [{ id: 8, attributes: { class: 'n' + i } }])] } } as unknown as RrwebEvent
      if (limit(ev)) kept += (ev.data as { attributes: { id: number }[] }).attributes.filter((a) => a.id === 7).length
    }
    expect(kept).toBeGreaterThan(150) // 100 at once, then about 10 a second
    expect(kept).toBeLessThan(220) // 600 without the limit
    await wait(1100)
    expect(released.length).toBe(1)
    expect(released[0]).toEqual([{ id: 7, attributes: { style: { opacity: '1' } } }]) // the last state; element 8 never waited
    // adds, removes and text are never thinned
    const add = { type: 3, timestamp: t0 + 10_001, data: { source: 0, adds: [{ parentId: 1, nextId: null, node: { type: 2, id: 9 } }], removes: [], texts: [], attributes: [{ id: 7, attributes: { style: { opacity: '0' } } }] } } as unknown as RrwebEvent
    expect(limit(add)).toBe(true)
    expect((add.data as { attributes: unknown[] }).attributes.length).toBe(1)
  })
})
