import { describe, expect, test } from 'bun:test'
import { start as startReplay } from '../src/replay'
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
