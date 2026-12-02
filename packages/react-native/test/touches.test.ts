import { describe, expect, test } from 'bun:test'
import type { IonBlinkClient } from '../src/client'
import { isMaskedTouch, markMaskedTouch, MASKED_TOUCH, rootTouches, type TouchEventLike } from '../src/touches'

/** A client that records what the root view hands it. */
function recorder() {
  const calls: string[] = []
  const c = {
    touch: (phase: string, x: number, y: number) => calls.push(`${phase} ${x},${y}`),
    tap: (x: number, y: number) => calls.push(`tap ${x},${y}`),
    error: (e: unknown) => calls.push('error ' + String(e)),
  }
  return { calls, client: c as unknown as IonBlinkClient }
}

const ev = (id: number, x: number, y: number, t = 1000): TouchEventLike => ({ nativeEvent: { changedTouches: [{ identifier: id, pageX: x, pageY: y, timestamp: t }] } })

/** What <IonBlinkMask>'s handler does before the event bubbles up to the root. */
const onMask = (e: TouchEventLike): TouchEventLike => {
  markMaskedTouch(e)
  return e
}

describe('touches on masked views', () => {
  test('the flag: set on nativeEvent by IonBlinkMask, read by the root (a frozen event too)', () => {
    const e = ev(1, 10, 10)
    expect(isMaskedTouch(e)).toBe(false)
    markMaskedTouch(e)
    expect(isMaskedTouch(e)).toBe(true)
    expect((e.nativeEvent as Record<string, unknown>)[MASKED_TOUCH]).toBe(true)
    const frozen = { nativeEvent: Object.freeze({ changedTouches: [] }) }
    expect(() => markMaskedTouch(frozen)).not.toThrow()
    expect(isMaskedTouch(frozen)).toBe(true)
    expect(isMaskedTouch(null)).toBe(false)
    expect(isMaskedTouch({ nativeEvent: undefined as never })).toBe(false)
  })

  test('a plain tap goes out as touches and a tap', () => {
    const r = recorder()
    const h = rootTouches(r.client)
    h.onStart(ev(1, 100, 200, 1000))
    h.onMove(ev(1, 101, 200, 1040))
    h.onEnd(ev(1, 101, 201, 1080))
    expect(r.calls).toEqual(['start 100,200', 'move 101,200', 'end 101,201', 'tap 101,201'])
  })

  test('a touch that starts on a masked view is dropped in every phase: no tap, no replay touch', () => {
    const r = recorder()
    const h = rootTouches(r.client)
    h.onStart(onMask(ev(3, 50, 60, 1000)))
    h.onMove(onMask(ev(3, 52, 60, 1020)))
    h.onEnd(onMask(ev(3, 52, 61, 1060)))
    expect(r.calls).toEqual([])
    // its later phases are dropped even when they arrive unflagged
    h.onStart(onMask(ev(4, 50, 60, 2000)))
    h.onMove(ev(4, 300, 300, 2020))
    h.onEnd(ev(4, 300, 301, 2060))
    h.onStart(onMask(ev(5, 50, 60, 3000)))
    h.onCancel(ev(5, 50, 60, 3020))
    expect(r.calls).toEqual([])
    // a flagged move or end of a touch that started elsewhere is dropped too (no tap from it)
    h.onStart(ev(6, 10, 10, 4000))
    h.onEnd(onMask(ev(6, 10, 10, 4050)))
    expect(r.calls).toEqual(['start 10,10'])
  })

  test('touch identifiers are reused: a new unflagged touch with a masked one\'s id is recorded', () => {
    const r = recorder()
    const h = rootTouches(r.client)
    h.onStart(onMask(ev(1, 50, 60, 1000)))
    // its end never reached the root
    h.onStart(ev(1, 200, 300, 2000))
    h.onEnd(ev(1, 200, 300, 2050))
    expect(r.calls).toEqual(['start 200,300', 'end 200,300', 'tap 200,300'])
  })
})
