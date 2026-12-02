import { describe, expect, test } from 'bun:test'
import { start as startReplay } from '../src/replay'
import type { RrwebEvent } from '../src/protocol'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('replay chunks', () => {
  test('a chunk with a click goes within 2 s, not at the lane interval', async () => {
    document.body.innerHTML = '<button id="go">Go</button>'
    const chunks: RrwebEvent[][] = []
    const h = startReplay({
      level: 'inputs',
      mask: [],
      block: [],
      send: (b) => void chunks.push(b),
      every: () => 60000,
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
      expect(chunks.length).toBe(2)
      const sent = chunks[1]!
      expect(sent.some((e) => e.type === 3 && (e.data as { source?: number }).source === 2)).toBe(true)
    } finally {
      h.stop()
    }
  }, 10000)
})
